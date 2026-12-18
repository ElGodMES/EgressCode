import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const adapterRule = createOxlintRuleHarness("eccode/no-orchestrator-adapter-io", {
  filename: "apps/server/src/mcp/OrchestratorMcpService.ts",
});

const testFileRule = createOxlintRuleHarness("eccode/no-orchestrator-adapter-io", {
  filename: "apps/server/src/mcp/OrchestratorMcpService.test.ts",
});

describe("eccode/no-orchestrator-adapter-io", () => {
  adapterRule.valid(
    "allows pure Effect wiring, core service delegation, and type-only I/O imports",
    `
      import type * as NodeFs from "node:fs";
      import { type FileSystem } from "effect/FileSystem";
      import type { HttpClient } from "effect/http";
      import type { ChecklistCapExtensionInput } from "../teamScratchpadStore.ts";
      import * as Context from "effect/Context";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as OrchestratorCoreService from "./OrchestratorCoreService.ts";

      export type AdapterDeps = {
        readonly fs?: typeof NodeFs;
        readonly effectFs?: FileSystem;
        readonly http?: HttpClient;
        readonly cap?: ChecklistCapExtensionInput;
      };

      export const adapterLayer = Layer.effectContext(
        Effect.map(OrchestratorCoreService.OrchestratorCoreService, () => Context.empty()),
      );
    `,
  );

  adapterRule.valid(
    "allows non-I/O imports from effect root and pure re-exports",
    `
      import { Effect, Layer, type FileSystem } from "effect";
      export { recoverOptionalMcpOperation } from "./OrchestratorOperationRecovery.ts";
      export type { FileSystem };
      export const ok = Layer.succeedContext(Effect.runSync(Effect.context()));
    `,
  );

  adapterRule.valid(
    "allows type-only imports from @effect/platform-node and effect/sql",
    `
      import type * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
      import { type NodeHttpClient } from "@effect/platform-node/NodeHttpClient";
      import type { SqlClient } from "effect/sql/SqlClient";

      export type RuntimeIoTypes = {
        readonly fs?: typeof NodeFileSystem;
        readonly http?: NodeHttpClient;
        readonly sql?: SqlClient;
      };
    `,
  );

  testFileRule.valid(
    "skips test files",
    `
      import * as NodeFs from "node:fs";
      export const read = () => NodeFs.existsSync(".");
    `,
  );

  adapterRule.invalid(
    "reports runtime Node filesystem imports",
    `
      import * as NodeFs from "node:fs";
      export const read = () => NodeFs.readFileSync("file.txt", "utf8");
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports runtime Effect FileSystem, process, and platform imports",
    `
      import * as FileSystem from "effect/FileSystem";
      import { ChildProcess } from "effect/process";
      export const refs = [FileSystem, ChildProcess];
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports runtime storage store imports while allowing type-only imports",
    `
      import { requestChecklistCapExtension } from "../teamScratchpadStore.ts";
      export const fn = requestChecklistCapExtension;
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports direct fetch and globalThis.fetch calls",
    `
      export const ping = () => fetch("https://example.test/health");
      export const pingGlobal = () => globalThis.fetch("https://example.test/health");
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports dynamic import and runtime re-export of I/O modules",
    `
      export * from "node:child_process";
      export const loadHttp = () => import("effect/http");
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports runtime @effect/platform-node/NodeFileSystem imports",
    `
      import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
      export const fsLayer = NodeFileSystem.layer;
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports runtime @effect/platform-node/NodeHttpClient imports",
    `
      import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
      export const httpLayer = NodeHttpClient.layer;
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );

  adapterRule.invalid(
    "reports runtime effect/sql/SqlClient imports",
    `
      import * as SqlClient from "effect/sql/SqlClient";
      export const sqlTag = SqlClient.SqlClient;
    `,
    (output) => {
      assert.match(output, /thin compatibility adapter without direct I\/O/);
    },
  );
});
