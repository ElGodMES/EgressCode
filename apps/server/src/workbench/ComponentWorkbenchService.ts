import type { ThreadId } from "@egresscode/contracts";
import { htmlRenderTheme } from "@egresscode/shared/htmlRender";
import * as HostProcess from "@egresscode/shared/HostProcess";
import {
  EC_CODE_DARK_THEME_COLORS,
  EC_CODE_LIGHT_THEME_COLORS,
  type ThemeAppearance,
} from "@egresscode/shared/themePalettes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId } from "../attachmentStore.ts";
import { resolveRootCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as HeadlessChrome from "../htmlRender/headlessChrome.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import * as ProcessRunner from "../processRunner.ts";

export class ComponentWorkbenchDeniedError extends Schema.TaggedError<
  ComponentWorkbenchDeniedError,
  { readonly brand: unique symbol }
>()("ComponentWorkbenchDeniedError", {
  target: Schema.String,
}) {
  override get message(): string {
    return `Component workbench target "${this.target}" reads or executes workspace files and requires a full-access caller allowed to run workspace code.`;
  }
}

export class ComponentWorkbenchPathError extends Schema.TaggedError<
  ComponentWorkbenchPathError,
  { readonly brand: unique symbol }
>()("ComponentWorkbenchPathError", {
  path: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.path} cannot be used: ${this.reason}.`;
  }
}

export class ComponentWorkbenchInputError extends Schema.TaggedError<
  ComponentWorkbenchInputError,
  { readonly brand: unique symbol }
>()("ComponentWorkbenchInputError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Invalid component workbench request: ${this.reason}.`;
  }
}

export class ComponentWorkbenchProcessError extends Schema.TaggedError<
  ComponentWorkbenchProcessError,
  { readonly brand: unique symbol }
>()("ComponentWorkbenchProcessError", {
  operation: Schema.Literals(["stage", "bundle", "compile", "lint"]),
  reason: Schema.String,
  code: Schema.optional(Schema.Literals(["toolchain_missing", "driver_error", "bad_mode"])),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const suffix =
      this.exitCode !== undefined
        ? ` (exit code ${this.exitCode})`
        : this.code !== undefined
          ? ` (${this.code})`
          : "";
    return `Component workbench ${this.operation} failed: ${this.reason}${suffix}.`;
  }
}

export class ComponentWorkbenchStoreError extends Schema.TaggedError<
  ComponentWorkbenchStoreError,
  { readonly brand: unique symbol }
>()("ComponentWorkbenchStoreError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The composite workbench screenshot could not be stored as a thread attachment.";
  }
}

export type ComponentWorkbenchError =
  | ComponentWorkbenchDeniedError
  | ComponentWorkbenchPathError
  | ComponentWorkbenchInputError
  | ComponentWorkbenchProcessError
  | ComponentWorkbenchStoreError;

export interface WorkbenchHtmlTarget {
  readonly kind: "html";
  readonly html?: string | undefined;
  readonly path?: string | undefined;
}

export interface WorkbenchComponentTarget {
  readonly kind: "component";
  readonly filePath: string;
  readonly exportName?: string | undefined;
  readonly fixturePath?: string | undefined;
  readonly props?: Readonly<Record<string, unknown>> | undefined;
}

export type ComponentWorkbenchTarget = WorkbenchHtmlTarget | WorkbenchComponentTarget;

export interface ComponentWorkbenchAttachment {
  readonly attachmentId: string;
  readonly markdownEmbed: string;
}

export type ComponentWorkbenchAttachmentPublisher = (input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly png: Uint8Array;
  readonly pngBase64: string;
}) => Effect.Effect<ComponentWorkbenchAttachment, ComponentWorkbenchStoreError>;

export interface ComponentWorkbenchRenderInput {
  readonly threadId: ThreadId;
  readonly target: ComponentWorkbenchTarget;
  readonly workspaceRoot: string;
  readonly allowWorkspaceExecution: boolean;
  readonly title?: string | undefined;
  readonly desktopWidth?: number | undefined;
  readonly mobileWidth?: number | undefined;
  readonly publishAttachment?: boolean | ComponentWorkbenchAttachmentPublisher | undefined;
  /** Workspace paths to shared client-runtime modules checked for web/mobile parity. */
  readonly checkParityPaths?: ReadonlyArray<string> | undefined;
}

export type WorkbenchCellId = "light-desktop" | "light-mobile" | "dark-desktop" | "dark-mobile";

export interface WorkbenchCell {
  readonly id: WorkbenchCellId;
  readonly theme: ThemeAppearance;
  readonly surface: "desktop" | "mobile";
  readonly viewportWidth: number;
  readonly contentHeight: number | null;
  readonly overflowPx: number;
}

export type WorkbenchGateStatus = "pass" | "warn" | "fail" | "unavailable" | "na";

export interface WorkbenchGate {
  readonly status: WorkbenchGateStatus;
  readonly summary: string;
}

export interface WorkbenchFinding {
  readonly file: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly message: string;
}

export interface ComponentWorkbenchTelemetry {
  readonly design: WorkbenchGate & { readonly findings: ReadonlyArray<WorkbenchFinding> };
  readonly compiler: WorkbenchGate & {
    readonly diagnostics: ReadonlyArray<{
      readonly message: string;
      readonly codeframe: string | null;
    }>;
  };
  readonly surfaces: {
    readonly web: WorkbenchGate;
    readonly desktop: WorkbenchGate;
    readonly mobile: WorkbenchGate;
    readonly i18n: WorkbenchGate;
  };
  readonly consoleErrors: number;
  readonly overflowCells: number;
}

export interface ComponentWorkbenchResult {
  readonly title: string;
  readonly kind: "html" | "component";
  readonly targetLabel: string;
  readonly png: Uint8Array;
  readonly pngBase64: string;
  readonly width: number;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly desktopWidth: number;
  readonly mobileWidth: number;
  readonly cells: ReadonlyArray<WorkbenchCell>;
  readonly telemetry: ComponentWorkbenchTelemetry;
  readonly warnings: ReadonlyArray<string>;
  readonly attachment: ComponentWorkbenchAttachment | null;
}

export type ComponentWorkbenchCaptureError =
  | HeadlessChrome.HtmlRenderBrowserError
  | PreviewBrowser.PreviewBrowserInstallError
  | PreviewBrowser.PreviewBrowserInstallingError
  | PreviewBrowser.PreviewBrowserUnsupportedError
  | PreviewBrowserHost.PreviewBrowserHostError;

export interface ComponentWorkbenchCaptureResult {
  readonly png: Uint8Array;
  readonly pngBase64?: string | undefined;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly consoleMessages: ReadonlyArray<HeadlessChrome.ConsoleMessage>;
}

export class ComponentWorkbenchCapture extends Context.Service<
  ComponentWorkbenchCapture,
  {
    readonly capture: (input: {
      readonly html: string;
      readonly width: number;
      readonly appearance: ThemeAppearance;
    }) => Effect.Effect<ComponentWorkbenchCaptureResult, ComponentWorkbenchCaptureError>;
  }
>()("ec/workbench/ComponentWorkbenchService/ComponentWorkbenchCapture") {}

const MAX_CONCURRENT_BROWSERS = 2;

const makeCapture = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const browsers = yield* Semaphore.make(MAX_CONCURRENT_BROWSERS);
  const noSandbox = PreviewBrowserHost.sandboxDisabled(yield* HostProcess.Environment);
  const setupCommand = yield* resolveRootCliCommand(PreviewBrowserHost.SETUP_SUBCOMMAND, [
    "--base-dir",
    config.baseDir,
  ]);

  const capture = Effect.fn("ComponentWorkbenchCapture.capture")(function* (input: {
    readonly html: string;
    readonly width: number;
    readonly appearance: ThemeAppearance;
  }) {
    const executable = yield* previewBrowser.executable;
    const shot = yield* browsers.withPermits(1)(
      HeadlessChrome.captureHtmlScreenshot({
        executable,
        noSandbox,
        html: input.html,
        width: input.width,
        urlFragment: "",
        appearance: input.appearance,
      }).pipe(
        Effect.provideContext(services),
        Effect.catchTags({
          HtmlRenderBrowserError: (error) =>
            error.output === undefined
              ? Effect.fail(error)
              : PreviewBrowserHost.diagnoseLaunchFailure({
                  executable,
                  setupCommand,
                  output: error.output,
                }).pipe(
                  Effect.provideContext(services),
                  Effect.flatMap((hostError) => Effect.fail(hostError ?? error)),
                ),
        }),
      ),
    );
    return {
      png: new Uint8Array(Buffer.from(shot.png, "base64")),
      pngBase64: shot.png,
      contentHeight: shot.contentHeight,
      capturedHeight: shot.capturedHeight,
      consoleMessages: shot.consoleMessages,
    } satisfies ComponentWorkbenchCaptureResult;
  });

  return ComponentWorkbenchCapture.of({ capture });
});

const captureLayer = Layer.effect(ComponentWorkbenchCapture, makeCapture);

const DEFAULT_DESKTOP_WIDTH = 768;
const MIN_DESKTOP_WIDTH = 240;
const MAX_DESKTOP_WIDTH = 1440;
const DEFAULT_MOBILE_WIDTH = 390;
const MIN_MOBILE_WIDTH = 320;
const MAX_MOBILE_WIDTH = 480;
const MAX_TITLE_LENGTH = 120;
const MAX_SOURCE_BYTES = 6 * 1024 * 1024;
const PROCESS_TIMEOUT = "120 seconds";
const PROCESS_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const METRICS_PREFIX = "__ecwb_metrics:";
const I18N_UNTRANSLATED_RULE = "eccode/no-untranslated-copy";

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Math.trunc(value)));

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttr = (text: string) =>
  escapeHtml(text).replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const themeVariablesCss = (appearance: ThemeAppearance) => {
  const theme = htmlRenderTheme(
    appearance === "light" ? EC_CODE_LIGHT_THEME_COLORS : EC_CODE_DARK_THEME_COLORS,
    appearance,
  );
  return Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value};`)
    .join("");
};

// A literal </script inside bundled JS ends the host script tag early; <\/ is safe in every JS lexical context.
const escapeScriptContent = (code: string) => code.replace(/<\/(script)/gi, "<\\/$1");
const escapeStyleContent = (code: string) => code.replace(/<\/(style)/gi, "<\\/$1");

const CELL_IDS: ReadonlyArray<WorkbenchCellId> = [
  "light-desktop",
  "light-mobile",
  "dark-desktop",
  "dark-mobile",
];

const cellTheme = (id: WorkbenchCellId): ThemeAppearance =>
  id.startsWith("dark") ? "dark" : "light";
const cellSurface = (id: WorkbenchCellId): "desktop" | "mobile" =>
  id.endsWith("mobile") ? "mobile" : "desktop";

const CELL_BASE_CSS = [
  "html,body{margin:0;padding:0;box-sizing:border-box;}",
  "*,*::before,*::after{box-sizing:inherit;}",
  "body{background:var(--background);color:var(--foreground);font-family:var(--font-sans);}",
].join("");

const themedDocument = (appearance: ThemeAppearance, userHtml: string) => {
  const themeBlock =
    `<style data-ecwb-theme-vars>:root{color-scheme:${appearance};${themeVariablesCss(appearance)}}` +
    `${CELL_BASE_CSS}</style>`;
  if (/<head[\s>]/i.test(userHtml)) {
    return userHtml.replace(/<head([^>]*)>/i, `<head$1>${themeBlock}`);
  }
  if (/<html[\s>]/i.test(userHtml)) {
    return userHtml.replace(/<html([^>]*)>/i, `<html$1><head>${themeBlock}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${themeBlock}</head><body>${userHtml}</body></html>`;
};

// HeadlessChrome settles after fonts + two animation frames, so measure on load + frame 1 before capture.
const MEASURE_SCRIPT = `<script>(function(){var logged=false;function measure(emit){var cells={};document.querySelectorAll("[data-ecwb-cell]").forEach(function(el){var id=el.getAttribute("data-ecwb-cell");var doc=el.tagName==="IFRAME"?el.contentDocument:null;var inner=doc?doc.documentElement:el;if(!inner)return;var h=Math.ceil(inner.scrollHeight);var sw=Math.ceil(inner.scrollWidth);var cw=doc?Math.ceil(inner.clientWidth):Math.ceil(el.clientWidth);var o=Math.max(0,sw-cw);if(doc)el.style.height=h+"px";cells[id]={h:h,sw:sw,cw:cw,o:o};var card=el.closest(".ecwb-cell-card");if(card){var meta=card.querySelector("[data-ecwb-meta]");if(meta)meta.textContent="h: "+h+"px"+(o>0?" - Overflow +"+o+"px":"");if(o>0)card.setAttribute("data-ecwb-overflow","1");}});var over=Object.keys(cells).filter(function(k){return cells[k].o>0;}).length;var badge=document.querySelector("[data-ecwb-overflow-badge]");if(badge){badge.textContent="Overflow: "+over+"/4 cells";badge.className="ecwb-badge "+(over===0?"ecwb-pass":"ecwb-fail");}if(emit&&!logged){logged=true;try{console.log(${JSON.stringify(METRICS_PREFIX)}+JSON.stringify(cells));}catch(e){}}}function schedule(){measure(false);requestAnimationFrame(function(){measure(true);});}if(document.readyState==="complete")schedule();else window.addEventListener("load",schedule);})();</script>`;

const MOUNT_SCRIPT = `<script>(function(){var mount=window.__ecwbMount;if(typeof mount!=="function")return;document.querySelectorAll("[data-ecwb-mount]").forEach(function(el){try{mount(el);}catch(e){el.setAttribute("data-ecwb-mount-error","1");el.textContent=String(e&&e.message||e);}});})();</script>`;

const CHROME_CSS = [
  ".ecwb-page{margin:0;padding:16px;font-family:var(--font-sans);background:var(--background);color:var(--foreground);}",
  ".ecwb-header{margin-bottom:12px;}",
  ".ecwb-title{font-weight:600;font-size:14px;margin-bottom:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".ecwb-badges{display:flex;flex-wrap:wrap;gap:6px;}",
  ".ecwb-badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;line-height:1.6;border:1px solid var(--border);background:var(--muted);color:var(--muted-foreground);}",
  ".ecwb-badge.ecwb-pass{border-color:var(--success);color:var(--success);}",
  ".ecwb-badge.ecwb-warn{border-color:var(--warning);color:var(--warning);}",
  ".ecwb-badge.ecwb-fail{border-color:var(--destructive);color:var(--destructive);}",
  ".ecwb-grid{display:grid;gap:12px;}",
  ".ecwb-cell-card{border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--card);}",
  ".ecwb-cell-card[data-ecwb-overflow]{border-color:var(--destructive);}",
  ".ecwb-cell-head{display:flex;justify-content:space-between;gap:8px;padding:6px 10px;font-size:11px;color:var(--muted-foreground);border-bottom:1px solid var(--border);background:var(--muted);}",
  ".ecwb-cell{overflow:hidden;background:var(--background);color:var(--foreground);font-family:var(--font-sans);}",
  ".ecwb-frame{display:block;border:0;overflow:hidden;}",
  "[data-ecwb-mount-error]{padding:8px;color:var(--destructive);font-size:12px;white-space:pre-wrap;}",
].join("");

const badgeClass = (status: WorkbenchGateStatus) =>
  status === "pass"
    ? "ecwb-pass"
    : status === "fail"
      ? "ecwb-fail"
      : status === "warn"
        ? "ecwb-warn"
        : "";

const gateBadge = (gate: WorkbenchGate) =>
  `<span class="ecwb-badge ${badgeClass(gate.status)}">${escapeHtml(gate.summary)}</span>`;

interface PreparedSurface {
  readonly kind: "html" | "component";
  readonly targetLabel: string;
  readonly bundleJs: string;
  readonly bundleCss: string;
  readonly lightDoc: string;
  readonly darkDoc: string;
  readonly componentSource: string | null;
  readonly lintFiles: ReadonlyArray<string>;
}

const composeCompositeHtml = (input: {
  readonly title: string;
  readonly targetLabel: string;
  readonly desktopWidth: number;
  readonly mobileWidth: number;
  readonly prepared: PreparedSurface;
  readonly gates: ReadonlyArray<WorkbenchGate>;
}) => {
  const pageWidth = input.desktopWidth + input.mobileWidth + 3 * 12 + 2 * 16;
  const cellWidth = (id: WorkbenchCellId) =>
    cellSurface(id) === "desktop" ? input.desktopWidth : input.mobileWidth;
  const cellHtml = (id: WorkbenchCellId) => {
    const theme = cellTheme(id);
    const width = cellWidth(id);
    const label = `${theme.toUpperCase()} - ${cellSurface(id) === "desktop" ? "Desktop" : "Mobile"} - ${width}px`;
    const body =
      input.prepared.kind === "component"
        ? `<div class="ecwb-cell ${theme}" data-ecwb-theme="${theme}" data-ecwb-cell="${id}" style="width:${width}px"><div data-ecwb-mount></div></div>`
        : `<iframe class="ecwb-frame" data-ecwb-cell="${id}" style="width:${width}px" scrolling="no" srcdoc="${escapeAttr(
            theme === "light" ? input.prepared.lightDoc : input.prepared.darkDoc,
          )}" onload="try{this.style.height=this.contentDocument.documentElement.scrollHeight+'px'}catch(e){}"></iframe>`;
    return `<section class="ecwb-cell-card"><div class="ecwb-cell-head"><span>${escapeHtml(label)}</span><span data-ecwb-meta></span></div>${body}</section>`;
  };
  const cells = CELL_IDS.map(cellHtml);
  const badges =
    input.gates.map(gateBadge).join("") +
    '<span class="ecwb-badge" data-ecwb-overflow-badge>Overflow: measuring</span>';
  const bundleScript =
    input.prepared.bundleJs.length === 0
      ? ""
      : `<script>${escapeScriptContent(input.prepared.bundleJs)}</script>${MOUNT_SCRIPT}`;
  const bundleStyle =
    input.prepared.bundleCss.length === 0
      ? ""
      : `<style>${escapeStyleContent(input.prepared.bundleCss)}</style>`;
  const cellThemeVars = `[data-ecwb-theme="light"]{color-scheme:light;${themeVariablesCss("light")}}[data-ecwb-theme="dark"]{color-scheme:dark;${themeVariablesCss("dark")}}`;
  const html =
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<style>:root{color-scheme:dark;${themeVariablesCss("dark")}}</style>` +
    `<style>${cellThemeVars}</style>` +
    `<style>${CHROME_CSS}</style>${bundleStyle}</head>` +
    `<body class="ecwb-page"><header class="ecwb-header">` +
    `<div class="ecwb-title">WORKBENCH - ${escapeHtml(input.title)} - ${escapeHtml(input.targetLabel)}</div>` +
    `<div class="ecwb-badges">${badges}</div></header>` +
    `<main class="ecwb-grid" style="grid-template-columns:${input.desktopWidth}px ${input.mobileWidth}px">` +
    `${cells[0]}${cells[1]}${cells[2]}${cells[3]}</main>` +
    `${bundleScript}${MEASURE_SCRIPT}</body></html>`;
  return { html, pageWidth };
};

// Staged into a temp dir so vite and oxc-transform-react resolve from the workspace, never apps/server.
const DRIVER_SOURCE = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const mode = process.argv[3];
const resolveModule = (name) => {
  for (const base of config.resolveBases) {
    try {
      const req = createRequire(join(base, "package.json"));
      return req.resolve(name);
    } catch {}
  }
  return null;
};
const importModule = async (name) => {
  const entry = resolveModule(name);
  if (!entry) return null;
  return import(pathToFileURL(entry).href);
};
const writeResult = (value) => writeFileSync(config.outPath, JSON.stringify(value));

try {
  if (mode === "compile") {
    const mod = await importModule("oxc-transform-react");
    const transform = mod && (mod.transform || (mod.default && mod.default.transform));
    if (typeof transform !== "function") {
      writeResult({ ok: false, code: "toolchain_missing", detail: "oxc-transform-react could not be resolved from the workspace." });
      process.exit(0);
    }
    const source = readFileSync(config.filePath, "utf8");
    const result = await transform(config.filePath, source, {
      jsx: { runtime: "automatic", development: false, refresh: false },
      reactCompiler: { reportDiagnostics: true },
    });
    writeResult({ ok: true, diagnostics: (result.errors || []).map((e) => ({ message: String(e.message || e), codeframe: e.codeframe || null })) });
  } else if (mode === "bundle") {
    const vite = (await importModule("vite")) || (await importModule("vite-plus"));
    if (!vite || typeof vite.build !== "function") {
      writeResult({ ok: false, code: "toolchain_missing", detail: "vite could not be resolved from the workspace." });
      process.exit(0);
    }
    const pluginReact = await importModule("@vitejs/plugin-react");
    const pluginTailwind = await importModule("@tailwindcss/vite");
    const plugins = [];
    if (pluginTailwind) plugins.push((pluginTailwind.default || pluginTailwind)());
    if (pluginReact) plugins.push((pluginReact.default || pluginReact)());
    const alias = {};
    if (config.webSrcDir && existsSync(config.webSrcDir)) alias["~"] = config.webSrcDir;
    for (const pkg of ["react-dom/client", "react/jsx-runtime", "react-dom", "react"]) {
      const resolved = resolveModule(pkg);
      if (resolved) alias[pkg] = resolved;
    }
    const output = await vite.build({
      configFile: false,
      root: config.workDir,
      logLevel: "silent",
      plugins,
      define: { "process.env.NODE_ENV": '"production"' },
      resolve: { alias, dedupe: ["react", "react-dom"] },
      esbuild: { jsx: "automatic" },
      build: {
        write: false,
        target: "es2022",
        minify: false,
        cssMinify: false,
        lib: { entry: config.entryPath, formats: ["iife"], name: "__ecwb" },
      },
    });
    const chunks = Array.isArray(output) ? output.flatMap((o) => o.output || []) : (output && output.output) || [];
    let js = "";
    let css = "";
    for (const item of chunks) {
      if (item.type === "chunk") js += item.code + "\\n";
      else if (item.type === "asset" && String(item.fileName).endsWith(".css")) css += String(item.source) + "\\n";
    }
    writeResult({ ok: true, js, css });
  } else {
    writeResult({ ok: false, code: "bad_mode", detail: "Unknown driver mode " + String(mode) });
  }
} catch (error) {
  writeResult({ ok: false, code: "driver_error", detail: String(error && (error.stack || error.message || error)).slice(0, 4000) });
}
`;

const DriverResult = Schema.Struct({
  ok: Schema.Boolean,
  code: Schema.optional(Schema.Literals(["toolchain_missing", "driver_error", "bad_mode"])),
  detail: Schema.optional(Schema.String),
  diagnostics: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        codeframe: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  js: Schema.optional(Schema.String),
  css: Schema.optional(Schema.String),
});

const encodeJsonUnknown = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeDriverResultJson = Schema.decodeUnknownEffect(Schema.fromJsonString(DriverResult));

const CellMetric = Schema.Struct({
  h: Schema.optional(Schema.Number),
  sw: Schema.optional(Schema.Number),
  cw: Schema.optional(Schema.Number),
  o: Schema.optional(Schema.Number),
});
const decodeMetricsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, CellMetric)),
);

const OxlintSpanLocation = Schema.Struct({
  line: Schema.optional(Schema.Number),
  column: Schema.optional(Schema.Number),
  start: Schema.optional(
    Schema.Struct({
      line: Schema.optional(Schema.Number),
      column: Schema.optional(Schema.Number),
    }),
  ),
});
const OxlintDiagnostic = Schema.Struct({
  filename: Schema.optional(Schema.String),
  severity: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  rule_id: Schema.optional(Schema.String),
  labels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        span: Schema.optional(OxlintSpanLocation),
      }),
    ),
  ),
});
const decodeOxlintJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      diagnostics: Schema.optional(Schema.Array(OxlintDiagnostic)),
    }),
  ),
);

const PLUGIN_RULE_CODE = /^([^\s()]+)\(([^()]+)\)\s*$/;
const normalizeLintRule = (rawRule: string): string => {
  const trimmed = rawRule.trim();
  const match = PLUGIN_RULE_CODE.exec(trimmed);
  if (match === null) return trimmed;
  const rawPlugin = match[1] ?? "";
  const ruleName = match[2] ?? "";
  const plugin =
    rawPlugin === "@shadcn/lint"
      ? "shadcn"
      : rawPlugin.startsWith("eslint-plugin-")
        ? rawPlugin.slice("eslint-plugin-".length)
        : rawPlugin;
  return `${plugin}/${ruleName}`;
};

const parseLintFindings = (stdout: string): ReadonlyArray<WorkbenchFinding> => {
  const start = stdout.indexOf("{");
  if (start < 0) return [];
  const parsed = decodeOxlintJson(stdout.slice(start));
  if (Option.isNone(parsed)) return [];
  return (parsed.value.diagnostics ?? []).map((d) => {
    const rawRule = d.code ?? d.rule_id ?? "";
    const rule = normalizeLintRule(rawRule);
    const span = d.labels?.[0]?.span;
    const line = span?.line ?? span?.start?.line ?? null;
    const column = span?.column ?? span?.start?.column ?? null;
    return {
      file: d.filename !== undefined ? d.filename.replaceAll("\\", "/") : "",
      line,
      column,
      rule,
      severity: d.severity === "error" ? "error" : "warning",
      message: d.message ?? rawRule,
    } satisfies WorkbenchFinding;
  });
};

const findingBelongsTo = (finding: WorkbenchFinding, files: ReadonlyArray<string>) => {
  const normalized = finding.file.replaceAll("\\", "/");
  return files.some(
    (file) =>
      normalized === file || normalized.endsWith(`/${file}`) || file.endsWith(`/${normalized}`),
  );
};

const entrySource = (input: {
  readonly filePath: string;
  readonly exportName: string;
  readonly fixturePath: string | null;
  readonly props: Readonly<Record<string, unknown>> | undefined;
  readonly indexCssPath: string | null;
  readonly i18nProviderPath: string | null;
}) => {
  const posix = (p: string) => p.replaceAll("\\", "/");
  const parts: Array<string> = [
    'import { createElement } from "react";',
    'import { flushSync } from "react-dom";',
    'import { createRoot } from "react-dom/client";',
  ];
  if (input.i18nProviderPath !== null) {
    parts.push(`import { I18nProvider } from ${JSON.stringify(posix(input.i18nProviderPath))};`);
  }
  if (input.indexCssPath !== null) {
    parts.push(`import ${JSON.stringify(posix(input.indexCssPath))};`);
  }
  parts.push(`import * as WbTargetModule from ${JSON.stringify(posix(input.filePath))};`);
  if (input.fixturePath !== null) {
    parts.push(`import * as WbFixtureModule from ${JSON.stringify(posix(input.fixturePath))};`);
    parts.push(
      "const wbFixture = (WbFixtureModule && (WbFixtureModule.props ?? WbFixtureModule.default ?? WbFixtureModule)) ?? {};",
    );
  } else {
    parts.push("const wbFixture = {};");
  }
  parts.push(`const wbInlineProps = ${JSON.stringify(input.props ?? {})};`);
  parts.push("const wbProps = { ...(wbFixture || {}), ...wbInlineProps };");
  parts.push(
    `const WbComponent = WbTargetModule[${JSON.stringify(input.exportName)}] ?? WbTargetModule.default;`,
  );
  const treeExpr =
    input.i18nProviderPath !== null
      ? "createElement(I18nProvider, null, createElement(WbComponent, wbProps))"
      : "createElement(WbComponent, wbProps)";
  parts.push(
    "window.__ecwbMount = function __ecwbMount(element) {" +
      'if (WbComponent === undefined || WbComponent === null) { element.setAttribute("data-ecwb-mount-error", "1"); element.textContent = "Export not found"; return; }' +
      `flushSync(function () { createRoot(element).render(${treeExpr}); });` +
      "};",
  );
  return parts.join("\n");
};

export class ComponentWorkbenchService extends Context.Service<
  ComponentWorkbenchService,
  {
    readonly render: (
      input: ComponentWorkbenchRenderInput,
    ) => Effect.Effect<
      ComponentWorkbenchResult,
      ComponentWorkbenchError | ComponentWorkbenchCaptureError
    >;
  }
>()("ec/workbench/ComponentWorkbenchService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const capture = yield* ComponentWorkbenchCapture;
  const runner = yield* ProcessRunner.ProcessRunner;

  const insideRoot = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return (
      relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const resolveContained = Effect.fn("ComponentWorkbenchService.resolveContained")(function* (
    root: string,
    target: string,
    description: string,
  ) {
    if (target.trim().length === 0) {
      return yield* new ComponentWorkbenchPathError({
        path: target,
        reason: `the ${description} path must not be empty`,
      });
    }
    const resolved = path.isAbsolute(target) ? path.normalize(target) : path.resolve(root, target);
    if (!insideRoot(root, resolved)) {
      return yield* new ComponentWorkbenchPathError({
        path: target,
        reason: `the ${description} must resolve inside the workspace root`,
      });
    }
    const real = yield* fs.realPath(resolved).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchPathError({
            path: target,
            reason: `the ${description} does not exist`,
            cause,
          }),
      ),
    );
    if (!insideRoot(root, real)) {
      return yield* new ComponentWorkbenchPathError({
        path: target,
        reason: `the ${description} escapes the workspace root through a link`,
      });
    }
    return real;
  });

  const readContained = Effect.fn("ComponentWorkbenchService.readContained")(function* (
    target: string,
    description: string,
  ) {
    const stat = yield* fs.stat(target).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchPathError({
            path: target,
            reason: `the ${description} could not be read`,
            cause,
          }),
      ),
    );
    if (stat.type !== "File") {
      return yield* new ComponentWorkbenchPathError({
        path: target,
        reason: `the ${description} must be a file`,
      });
    }
    if (stat.size > MAX_SOURCE_BYTES) {
      return yield* new ComponentWorkbenchPathError({
        path: target,
        reason: `the ${description} is too large`,
      });
    }
    return yield* fs.readFileString(target).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchPathError({
            path: target,
            reason: `the ${description} could not be read`,
            cause,
          }),
      ),
    );
  });

  const runToolchain = Effect.fn("ComponentWorkbenchService.runToolchain")(function* (input: {
    readonly operation: "bundle" | "compile" | "lint";
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
  }) {
    return yield* runner
      .run({
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
        timeout: PROCESS_TIMEOUT,
        maxOutputBytes: PROCESS_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ComponentWorkbenchProcessError({
              operation: input.operation,
              reason: "the workspace toolchain process could not run",
              cause,
            }),
        ),
      );
  });

  const runDriver = Effect.fn("ComponentWorkbenchService.runDriver")(function* (input: {
    readonly stageDir: string;
    readonly mode: "compile" | "bundle";
    readonly config: Readonly<Record<string, unknown>>;
  }) {
    const configPath = path.join(input.stageDir, `driver-${input.mode}.json`);
    const outPath = path.join(input.stageDir, `driver-${input.mode}-result.json`);
    const encodedConfig = yield* encodeJsonUnknown({ ...input.config, outPath }).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchProcessError({
            operation: input.mode,
            reason: "the driver configuration could not be encoded",
            cause,
          }),
      ),
    );
    yield* fs.writeFileString(configPath, encodedConfig).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchProcessError({
            operation: input.mode,
            reason: "the driver configuration could not be written",
            cause,
          }),
      ),
    );
    yield* fs
      .writeFileString(path.join(input.stageDir, "workbench-driver.mjs"), DRIVER_SOURCE)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ComponentWorkbenchProcessError({
              operation: input.mode,
              reason: "the toolchain driver could not be written",
              cause,
            }),
        ),
      );
    const output = yield* runToolchain({
      operation: input.mode,
      command: process.execPath,
      args: [path.join(input.stageDir, "workbench-driver.mjs"), configPath, input.mode],
      cwd: input.stageDir,
    });
    if (output.code !== 0) {
      return yield* new ComponentWorkbenchProcessError({
        operation: input.mode,
        reason: "the toolchain process exited with a non-zero status",
        ...(output.code === null ? {} : { exitCode: Number(output.code) }),
      });
    }
    const raw = yield* fs.readFileString(outPath).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchProcessError({
            operation: input.mode,
            reason: "the toolchain process produced no result",
            cause,
          }),
      ),
    );
    return yield* decodeDriverResultJson(raw).pipe(
      Effect.mapError(
        (cause) =>
          new ComponentWorkbenchProcessError({
            operation: input.mode,
            reason: "the toolchain process produced an unreadable result",
            cause,
          }),
      ),
    );
  });

  const runLint = Effect.fn("ComponentWorkbenchService.runLint")(function* (input: {
    readonly root: string;
    readonly files: ReadonlyArray<string>;
  }) {
    const vpBin = path.join(input.root, "node_modules", "vite-plus", "bin", "vp");
    if (!(yield* fs.exists(vpBin).pipe(Effect.orElseSucceed(() => false)))) {
      return { status: "unavailable" as const, findings: [] as ReadonlyArray<WorkbenchFinding> };
    }
    const output = yield* runToolchain({
      operation: "lint",
      command: process.execPath,
      args: [vpBin, "lint", "--format", "json", "-W", I18N_UNTRANSLATED_RULE, ...input.files],
      cwd: input.root,
    }).pipe(
      Effect.catchTags({
        ComponentWorkbenchProcessError: () =>
          Effect.succeed(null as ProcessRunner.ProcessRunOutput | null),
      }),
    );
    if (output === null) {
      return { status: "unavailable" as const, findings: [] as ReadonlyArray<WorkbenchFinding> };
    }
    return { status: "ok" as const, findings: parseLintFindings(output.stdout) };
  });

  const posixRelative = (root: string, absolute: string) =>
    path.relative(root, absolute).replaceAll("\\", "/");

  const optionalPath = (candidate: string | null) =>
    candidate !== null
      ? fs.exists(candidate).pipe(
          Effect.orElseSucceed(() => false),
          Effect.map((ok) => (ok ? candidate : null)),
        )
      : Effect.succeed(null);

  const storeDefaultAttachment = Effect.fn("ComponentWorkbenchService.storeDefaultAttachment")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly title: string;
      readonly png: Uint8Array;
      readonly warnings: Array<string>;
    }) {
      const attachmentId = createAttachmentId(input.threadId, "png");
      if (attachmentId === null) {
        input.warnings.push(
          "The composite PNG was not published: the thread id is not attachment-safe.",
        );
        return null;
      }
      const relativePath = `${attachmentId}.png`;
      const filePath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath,
      });
      if (filePath === null) {
        input.warnings.push("The composite PNG was not published: the attachment path was unsafe.");
        return null;
      }
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
        Effect.mapError((cause) => new ComponentWorkbenchStoreError({ cause })),
        Effect.uninterruptible,
      );
      yield* fs.writeFile(filePath, input.png).pipe(
        Effect.mapError((cause) => new ComponentWorkbenchStoreError({ cause })),
        Effect.uninterruptible,
      );
      const safeAlt = input.title.replaceAll("[", "(").replaceAll("]", ")").replaceAll("\n", " ");
      return {
        attachmentId,
        markdownEmbed: `![${safeAlt}](attachment:${attachmentId})`,
      } satisfies ComponentWorkbenchAttachment;
    },
  );

  const prepareComponent = Effect.fn("ComponentWorkbenchService.prepareComponent")(function* (
    root: string,
    target: WorkbenchComponentTarget,
    checkParityPaths: ReadonlyArray<string>,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const stage = yield* fs.makeTempDirectoryScoped({ prefix: "ec-workbench-" }).pipe(
          Effect.mapError(
            (cause) =>
              new ComponentWorkbenchProcessError({
                operation: "stage",
                reason: "a temporary workbench directory could not be created",
                cause,
              }),
          ),
        );
        const fileReal = yield* resolveContained(root, target.filePath, "component file");
        const source = yield* readContained(fileReal, "component file");
        const fixtureReal =
          target.fixturePath !== undefined
            ? yield* resolveContained(root, target.fixturePath, "fixture file")
            : null;
        if (fixtureReal !== null) {
          yield* readContained(fixtureReal, "fixture file");
        }
        const parityReal = yield* Effect.forEach(checkParityPaths, (p) =>
          resolveContained(root, p, "parity file"),
        );

        const workDir = path.join(stage, "work");
        yield* fs.makeDirectory(workDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ComponentWorkbenchProcessError({
                operation: "stage",
                reason: "the workbench staging directory could not be created",
                cause,
              }),
          ),
        );
        const entryPath = path.join(workDir, "workbench-entry.mjs");
        const resolveBases = [path.dirname(fileReal), path.join(root, "apps", "web"), root];
        const webSrcDir = path.join(root, "apps", "web", "src");
        const indexCssPath = yield* optionalPath(path.join(webSrcDir, "index.css"));
        const i18nProviderPath = yield* optionalPath(
          path.join(webSrcDir, "i18n", "I18nProvider.tsx"),
        );
        const exportName =
          target.exportName !== undefined && target.exportName.trim().length > 0
            ? target.exportName.trim()
            : "default";
        yield* fs
          .writeFileString(
            entryPath,
            entrySource({
              filePath: fileReal,
              exportName,
              fixturePath: fixtureReal,
              props: target.props,
              indexCssPath,
              i18nProviderPath,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ComponentWorkbenchProcessError({
                  operation: "stage",
                  reason: "the component entry harness could not be written",
                  cause,
                }),
            ),
          );

        const bundle = yield* runDriver({
          stageDir: stage,
          mode: "bundle",
          config: { workDir, entryPath, resolveBases, webSrcDir },
        });
        if (!bundle.ok) {
          return yield* new ComponentWorkbenchProcessError({
            operation: "bundle",
            reason: "the component bundle could not be produced",
            ...(bundle.code === undefined ? {} : { code: bundle.code }),
            ...(bundle.detail === undefined ? {} : { cause: new Error(bundle.detail) }),
          });
        }

        const compile = yield* runDriver({
          stageDir: stage,
          mode: "compile",
          config: { filePath: fileReal, resolveBases },
        }).pipe(
          Effect.catchTags({
            ComponentWorkbenchProcessError: () => Effect.succeed(null),
          }),
        );

        const componentFiles = [
          posixRelative(root, fileReal),
          ...(fixtureReal !== null ? [posixRelative(root, fixtureReal)] : []),
        ];
        const parityFiles = parityReal.map((p) => posixRelative(root, p));
        const lintFiles = [...new Set([...componentFiles, ...parityFiles])];
        const lint = yield* runLint({ root, files: lintFiles });

        return {
          kind: "component" as const,
          targetLabel: posixRelative(root, fileReal),
          bundleJs: bundle.js ?? "",
          bundleCss: bundle.css ?? "",
          lightDoc: "",
          darkDoc: "",
          componentSource: source,
          lintFiles,
          componentFiles,
          lint,
          compile,
          parityFiles,
        };
      }),
    );
  });

  const render = Effect.fn("ComponentWorkbenchService.render")(function* (
    input: ComponentWorkbenchRenderInput,
  ) {
    const target = input.target;
    const needsWorkspace =
      target.kind === "component" ||
      (target.kind === "html" && target.path !== undefined) ||
      (input.checkParityPaths?.length ?? 0) > 0;
    if (needsWorkspace && !input.allowWorkspaceExecution) {
      const label =
        target.kind === "component" ? target.filePath : (target.path ?? "checkParityPaths");
      return yield* new ComponentWorkbenchDeniedError({ target: label });
    }

    const desktopWidth = clamp(
      input.desktopWidth ?? DEFAULT_DESKTOP_WIDTH,
      MIN_DESKTOP_WIDTH,
      MAX_DESKTOP_WIDTH,
    );
    const mobileWidth = clamp(
      input.mobileWidth ?? DEFAULT_MOBILE_WIDTH,
      MIN_MOBILE_WIDTH,
      MAX_MOBILE_WIDTH,
    );
    const warnings: Array<string> = [];

    let prepared: PreparedSurface;
    let lintResult:
      | { readonly status: "unavailable"; readonly findings: ReadonlyArray<WorkbenchFinding> }
      | { readonly status: "ok"; readonly findings: ReadonlyArray<WorkbenchFinding> } = {
      status: "unavailable",
      findings: [],
    };
    let compileResult: typeof DriverResult.Type | null = null;
    let componentFiles: ReadonlyArray<string> = [];
    let parityFiles: ReadonlyArray<string> = [];
    let targetLabel = "inline HTML";

    if (target.kind === "component") {
      const root = yield* fs.realPath(input.workspaceRoot).pipe(
        Effect.mapError(
          (cause) =>
            new ComponentWorkbenchInputError({
              reason: "the workspace root does not exist",
              cause,
            }),
        ),
      );
      const component = yield* prepareComponent(root, target, input.checkParityPaths ?? []);
      prepared = component;
      lintResult = component.lint;
      compileResult = component.compile;
      componentFiles = component.componentFiles;
      parityFiles = component.parityFiles;
      targetLabel = component.targetLabel;
      if (compileResult === null || !compileResult.ok) {
        warnings.push("React Compiler diagnostics were unavailable.");
      }
      if (lintResult.status === "unavailable") {
        warnings.push("Workspace lint diagnostics were unavailable.");
      }
    } else {
      const root =
        target.path !== undefined || (input.checkParityPaths?.length ?? 0) > 0
          ? yield* fs.realPath(input.workspaceRoot).pipe(
              Effect.mapError(
                (cause) =>
                  new ComponentWorkbenchInputError({
                    reason: "the workspace root does not exist",
                    cause,
                  }),
              ),
            )
          : null;
      let userHtml: string;
      if (target.path !== undefined && target.html !== undefined) {
        return yield* new ComponentWorkbenchInputError({
          reason: "pass either inline html or a workspace path, not both",
        });
      } else if (target.path !== undefined) {
        if (root === null) {
          return yield* new ComponentWorkbenchInputError({
            reason: "a workspace root is required to read a path target",
          });
        }
        const fileReal = yield* resolveContained(root, target.path, "HTML file");
        userHtml = yield* readContained(fileReal, "HTML file");
        targetLabel = posixRelative(root, fileReal);
      } else if (target.html !== undefined && target.html.trim().length > 0) {
        userHtml = target.html;
      } else {
        return yield* new ComponentWorkbenchInputError({
          reason: "an html target needs inline html or a workspace path",
        });
      }
      if (root !== null && (input.checkParityPaths?.length ?? 0) > 0) {
        const parityReal = yield* Effect.forEach(input.checkParityPaths ?? [], (p) =>
          resolveContained(root, p, "parity file"),
        );
        parityFiles = parityReal.map((p) => posixRelative(root, p));
        lintResult = yield* runLint({ root, files: parityFiles });
        if (lintResult.status === "unavailable") {
          warnings.push("Workspace lint diagnostics were unavailable.");
        }
      }
      prepared = {
        kind: "html",
        targetLabel,
        bundleJs: "",
        bundleCss: "",
        lightDoc: themedDocument("light", userHtml),
        darkDoc: themedDocument("dark", userHtml),
        componentSource: null,
        lintFiles: parityFiles,
      };
    }

    const title = (
      input.title !== undefined && input.title.trim().length > 0 ? input.title.trim() : targetLabel
    ).slice(0, MAX_TITLE_LENGTH);

    const isComponent = prepared.kind === "component";
    const i18nFindings = lintResult.findings.filter(
      (f) =>
        f.rule === I18N_UNTRANSLATED_RULE &&
        (componentFiles.length === 0 || findingBelongsTo(f, componentFiles)),
    );
    const designFindings = lintResult.findings.filter(
      (f) => f.rule !== I18N_UNTRANSLATED_RULE && findingBelongsTo(f, componentFiles),
    );
    const parityFindings = lintResult.findings.filter((f) => findingBelongsTo(f, parityFiles));

    const design: ComponentWorkbenchTelemetry["design"] = !isComponent
      ? { status: "na", summary: "Design: N/A (static HTML)", findings: [] }
      : lintResult.status !== "ok"
        ? { status: "unavailable", summary: "Design: unavailable", findings: [] }
        : designFindings.length === 0
          ? { status: "pass", summary: "Design: 0 findings", findings: [] }
          : {
              status: "fail",
              summary: `Design: ${designFindings.length} finding${designFindings.length === 1 ? "" : "s"}`,
              findings: designFindings,
            };
    const compilerDiagnostics: ComponentWorkbenchTelemetry["compiler"]["diagnostics"] =
      compileResult !== null && compileResult.ok
        ? (compileResult.diagnostics ?? []).map((d) => ({
            message: d.message,
            codeframe: d.codeframe ?? null,
          }))
        : [];
    const compiler: ComponentWorkbenchTelemetry["compiler"] = !isComponent
      ? { status: "na", summary: "React Compiler: N/A (static HTML)", diagnostics: [] }
      : compileResult === null || !compileResult.ok
        ? { status: "unavailable", summary: "React Compiler: unavailable", diagnostics: [] }
        : compilerDiagnostics.length === 0
          ? { status: "pass", summary: "React Compiler: compiled", diagnostics: [] }
          : {
              status: "fail",
              summary: `React Compiler: ${compilerDiagnostics.length} bailout${compilerDiagnostics.length === 1 ? "" : "s"}`,
              diagnostics: compilerDiagnostics,
            };
    const i18n: WorkbenchGate =
      !isComponent || lintResult.status !== "ok"
        ? { status: "na", summary: "i18n: N/A" }
        : i18nFindings.length === 0
          ? { status: "pass", summary: "i18n: 0 unwrapped" }
          : {
              status: "warn",
              summary: `i18n: ${i18nFindings.length} unwrapped`,
            };
    const desktop: WorkbenchGate = !isComponent
      ? { status: "na", summary: "Desktop: N/A" }
      : (() => {
          const source = prepared.componentSource ?? "";
          if (!/desktopBridge/.test(source)) {
            return { status: "pass" as const, summary: "Desktop: OK" };
          }
          const guarded =
            /isElectron|typeof window\.desktopBridge|"desktopBridge" in window|'desktopBridge' in window|window\.desktopBridge\?\./.test(
              source,
            );
          return guarded
            ? { status: "pass" as const, summary: "Desktop: OK" }
            : {
                status: "warn" as const,
                summary: "Desktop: unguarded desktopBridge access",
              };
        })();
    const mobile: WorkbenchGate =
      parityFiles.length === 0
        ? { status: "na", summary: "Mobile: web-only (N/A)" }
        : lintResult.status !== "ok"
          ? { status: "unavailable", summary: "Mobile: parity check unavailable" }
          : parityFindings.length === 0
            ? {
                status: "pass",
                summary: `Mobile: shared logic OK (${parityFiles.length} files)`,
              }
            : {
                status: "warn",
                summary: `Mobile: ${parityFindings.length} shared-logic finding${parityFindings.length === 1 ? "" : "s"}`,
              };

    const { html, pageWidth } = composeCompositeHtml({
      title,
      targetLabel,
      desktopWidth,
      mobileWidth,
      prepared,
      gates: [design, compiler, desktop, mobile, i18n],
    });

    const screenshot = yield* capture.capture({ html, width: pageWidth, appearance: "dark" });
    const pngBase64 = screenshot.pngBase64 ?? Buffer.from(screenshot.png).toString("base64");

    const consoleMessages = screenshot.consoleMessages;
    const consoleErrors = consoleMessages.filter((m) => m.level === "error").length;
    const metricsText = consoleMessages.find((m) => m.text.startsWith(METRICS_PREFIX))?.text;
    let metrics: Readonly<Record<string, typeof CellMetric.Type>> = {};
    if (metricsText !== undefined) {
      const decoded = decodeMetricsJson(metricsText.slice(METRICS_PREFIX.length));
      if (Option.isSome(decoded)) {
        metrics = decoded.value;
      } else {
        warnings.push("Cell metrics could not be parsed from the captured page.");
      }
    } else {
      warnings.push("Cell metrics were not reported by the captured page.");
    }
    const cells: ReadonlyArray<WorkbenchCell> = CELL_IDS.map((id) => {
      const cell = metrics[id];
      const sw = cell?.sw;
      const cw = cell?.cw;
      return {
        id,
        theme: cellTheme(id),
        surface: cellSurface(id),
        viewportWidth: cellSurface(id) === "desktop" ? desktopWidth : mobileWidth,
        contentHeight: typeof cell?.h === "number" ? cell.h : null,
        overflowPx:
          typeof cell?.o === "number"
            ? cell.o
            : typeof sw === "number" && typeof cw === "number"
              ? Math.max(0, sw - cw)
              : 0,
      } satisfies WorkbenchCell;
    });
    const overflowCells = cells.filter((cell) => cell.overflowPx > 0).length;

    const web: WorkbenchGate =
      consoleErrors > 0
        ? {
            status: "fail",
            summary: `Web: ${consoleErrors} console error${consoleErrors === 1 ? "" : "s"}`,
          }
        : overflowCells > 0
          ? {
              status: "warn",
              summary: `Web: ${overflowCells} cell${overflowCells === 1 ? "" : "s"} overflow`,
            }
          : { status: "pass", summary: "Web: OK" };

    const telemetry: ComponentWorkbenchTelemetry = {
      design,
      compiler,
      surfaces: { web, desktop, mobile, i18n },
      consoleErrors,
      overflowCells,
    };

    let attachment: ComponentWorkbenchAttachment | null = null;
    if (typeof input.publishAttachment === "function") {
      attachment = yield* input.publishAttachment({
        threadId: input.threadId,
        title,
        png: screenshot.png,
        pngBase64,
      });
    } else if (input.publishAttachment !== false) {
      attachment = yield* storeDefaultAttachment({
        threadId: input.threadId,
        title,
        png: screenshot.png,
        warnings,
      });
    }

    return {
      title,
      kind: prepared.kind,
      targetLabel,
      png: screenshot.png,
      pngBase64,
      width: pageWidth,
      contentHeight: screenshot.contentHeight,
      capturedHeight: screenshot.capturedHeight,
      desktopWidth,
      mobileWidth,
      cells,
      telemetry,
      warnings,
      attachment,
    } satisfies ComponentWorkbenchResult;
  });

  return ComponentWorkbenchService.of({ render });
});

export const ComponentWorkbenchServiceLayer = Layer.effect(ComponentWorkbenchService, make);

export const layer = ComponentWorkbenchServiceLayer.pipe(
  Layer.provide(Layer.mergeAll(captureLayer, ProcessRunner.layer)),
);
