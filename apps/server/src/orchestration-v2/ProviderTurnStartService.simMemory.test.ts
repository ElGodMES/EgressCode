import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { NodeId, ThreadId } from "@egresscode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { boundTurn1ContextBlocks } from "../mcp/OrchestratorMcpService.ts";

import {
  persistDelegatedSimSelection,
  readDelegatedSimSelection,
  removeDelegatedSimSelection,
} from "../simMemory/delegatedSimSelectionStore.ts";

it.effect("only returns server-owned delegated selections to the bound child", () =>
  Effect.gen(function* () {
    const taskId = NodeId.make("task:sim-selection");
    const childThreadId = ThreadId.make("thread:sim-selection");
    const records = [{ recordId: "retained-lesson", revision: 2 }];
    yield* persistDelegatedSimSelection({ taskId, childThreadId, records });
    expect(yield* readDelegatedSimSelection(taskId, ThreadId.make("thread:other"))).toEqual([]);
    expect(yield* readDelegatedSimSelection(taskId, childThreadId)).toEqual(records);
    yield* removeDelegatedSimSelection(taskId);
    expect(yield* readDelegatedSimSelection(taskId, childThreadId)).toEqual([]);
  }),
);

it.live(
  "persists only complete SIM bullets after the delegated Turn 1 host and workspace budget",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const taskId = NodeId.make("task:bounded");
          const childThreadId = ThreadId.make("thread:bounded");
          const host = "<host_environment>Windows 🪟</host_environment>";
          const open = "<preinjected_workspace_context>\n";
          const close = "\n</preinjected_workspace_context>";
          const retained = "- [lesson-a] Keep this advice";
          const dropped = "- [lesson-b] " + "Too much detail ".repeat(100);
          const block = `${host}\n\n${open}${retained}\n${dropped}${close}`;
          const a = block.indexOf(retained);
          const b = block.indexOf(dropped);
          const keep = { recordId: "lesson-a", revision: 2 };
          const bounded = boundTurn1ContextBlocks({
            preinjectedRootContext: block,
            maxBytes: Buffer.byteLength(`${host}\n\n${open}${retained}${close}`, "utf8") + 100,
            selectedSimMemorySpans: [
              { ...keep, startOffset: a, endOffset: a + retained.length },
              { recordId: "lesson-b", revision: 1, startOffset: b, endOffset: b + dropped.length },
            ],
          });
          expect(bounded.preinjectedRootContext).toContain(retained);
          expect(bounded.preinjectedRootContext).not.toContain(dropped);
          yield* persistDelegatedSimSelection({
            taskId,
            childThreadId,
            records: bounded.selectedSimMemory,
          });
          expect(yield* readDelegatedSimSelection(taskId, childThreadId)).toEqual([keep]);
          const selectionDir = path.join(config.stateDir, "delegated-sim-selections");
          const files = yield* fs.readDirectory(selectionDir);
          expect(files).toHaveLength(1);
          const file = path.join(selectionDir, files[0]!);
          yield* fs.writeFileString(
            file,
            JSON.stringify({
              taskId: "task:foreign",
              childThreadId,
              records: [keep],
            }),
          );
          expect(yield* readDelegatedSimSelection(taskId, childThreadId)).toEqual([]);
          yield* fs.writeFileString(file, '{"invalid":');
          expect(yield* readDelegatedSimSelection(taskId, childThreadId)).toEqual([]);
          yield* persistDelegatedSimSelection({ taskId, childThreadId, records: [] });
          expect(yield* fs.readDirectory(selectionDir)).toEqual([]);
        }).pipe(Effect.provide(ServerConfig.layerTest(cwd, { prefix: "sim-selection-" })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
