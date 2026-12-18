// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime or sub-millisecond mtime, which the cache tests compare.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@egresscode/contracts";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";

import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  ANTIGRAVITY_USAGE_DB_CACHE_FILE,
  type AntigravityScanStats,
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "./antigravityUsageReader.ts";

const openDatabase = Effect.fn("openDatabase")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);
  return {
    exec: (statement: string) => sql.unsafe(statement),
    run: (statement: string, params: ReadonlyArray<unknown>) => sql.unsafe(statement, params),
  };
});

const seedDatabase = <E>(
  filename: string,
  seed: (db: Effect.Success<ReturnType<typeof openDatabase>>) => Effect.Effect<void, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* seed(yield* openDatabase(filename));
    }),
  );

const tempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
});

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

const TABLES =
  "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)";

const createTables = (db: Effect.Success<ReturnType<typeof openDatabase>>) =>
  Effect.forEach(TABLES.split("; "), db.exec, { discard: true });

const records = (result: Effect.Success<ReturnType<typeof readAntigravityUsage>>) =>
  result.files.flatMap((file) => file.records);

describe("readAntigravityUsage", () => {
  it.effect("learns numeric models from offline metadata and refreshes cached resolutions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* tempDir;
      const cache = makeAntigravityUsageCache();
      yield* seedDatabase(path.join(dir, "a-usage.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, id] of [9001, 9002, 1319].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, [...protoNumber(1, id), ...protoNumber(2, 10)])),
            ]);
          }
        }),
      );
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first)[0]?.model, "antigravity-model-9001");
      const evidence = path.join(dir, "z-names.db");
      yield* seedDatabase(evidence, (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, [id, name]] of (
            [
              [9001, "Gemini 9.1 Flash (High)"],
              [9002, "Gemini default"],
              [1319, "Gemini 9.2 Flash"],
            ] as const
          ).entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, id),
                  ...protoText(19, "gemini-default"),
                  ...protoText(21, name),
                ]),
              ),
            ]);
          }
        }),
      );
      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-9.1-flash-high", "gemini-9.1-flash"],
          ["antigravity-model-9002", undefined],
          ["gemini-9.2-flash", undefined],
        ],
      );
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(next));
      yield* fs.remove(evidence);
      assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 0, cache)), records(first));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps explicit model evidence separate from retries and conflicting names", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "conflicts.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 9.1 Flash", "Gemini 9.2 Flash"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 1319),
                  ...protoText(19, name),
                  ...protoBytes(4, [
                    ...protoNumber(1, 1319),
                    ...protoNumber(2, 10),
                    ...protoText(11, `r-${idx}`),
                  ]),
                  ...protoBytes(
                    17,
                    protoBytes(2, [...protoNumber(1, 1026), ...protoNumber(2, 12)]),
                  ),
                ]),
              ),
            ]);
          }
          for (const [idx, id] of [1319, 9003].entries()) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              10 + idx,
              new Uint8Array(
                protoBytes(9, [
                  ...protoNumber(1, id),
                  ...protoNumber(2, 10),
                  ...(idx === 0 ? protoText(11, "r-0") : []),
                ]),
              ),
            ]);
          }
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 10)])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 9.3 Flash"),
                ...protoBytes(17, protoBytes(2, [...protoNumber(1, 9004), ...protoNumber(2, 10)])),
              ]),
            ),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            4,
            new Uint8Array([
              ...protoBytes(24, protoText(12, "Claude 5.5 Opus (Thinking)")),
              ...protoBytes(9, [...protoNumber(1, 9005), ...protoNumber(2, 10)]),
            ]),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result)
          .map(({ model }) => model)
          .sort(),
        [
          "gemini-9.1-flash",
          "antigravity-model-9003",
          "antigravity-model-1319",
          "claude-opus-4-6",
          "gemini-9.2-flash",
          "claude-opus-4-6",
          "antigravity-model-9004",
          "claude-opus-5-5-thinking",
        ].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "deduplicates Antigravity generation and step usage while preserving retry model and token buckets",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const stamp = protoNumber(1, 1780000000);
        const usage = [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoNumber(4, 5),
          ...protoNumber(5, 20),
          ...protoNumber(9, 10),
          ...protoText(11, "response-1"),
        ];
        const retry = [
          ...protoNumber(1, 1026),
          ...protoNumber(2, 12),
          ...protoNumber(3, 3),
          ...protoText(11, "retry-1"),
        ];
        const generation = protoBytes(1, [
          ...protoBytes(4, usage),
          ...protoText(19, "Gemini 3 Pro"),
          ...protoBytes(9, protoBytes(4, stamp)),
        ]);
        const step = [
          ...protoBytes(9, usage),
          ...protoBytes(8, stamp),
          ...protoBytes(28, protoBytes(2, retry)),
        ];
        yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generation),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [0, new Uint8Array(step)]);
          }),
        );
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, []);
        const read = records(result);
        assert.strictEqual(read.length, 2);
        const main = read.find((record) => record.model === "gemini-3-pro");
        assert.isDefined(main);
        assert.strictEqual(main?.timestampMs, 1780000000000);
        assert.strictEqual(main?.sessionId, "session-1");
        assert.deepStrictEqual(main?.totals, {
          uncachedInputTokens: 100,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          outputTokens: 40,
          reasoningTokens: 10,
        });
        assert.strictEqual(
          read.find((record) => record.model === "claude-opus-4-6")?.totals.uncachedInputTokens,
          12,
        );
        assert.deepStrictEqual(records(yield* readAntigravityUsage(dir, 1780000000001)), []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the matching Antigravity generation model for each model-less step", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "model-switch.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of ["Gemini 3 Pro", "Claude Opus 4.6"].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.model),
        ["gemini-3-pro", "claude-opus-4-6"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices Antigravity effort and routing variants at their base model", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "variants.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(1, protoText(19, "Gemini 3.7 Flash Control"))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, protoNumber(2, 10))),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1319), ...protoNumber(2, 11)])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            2,
            new Uint8Array(protoBytes(9, [...protoNumber(1, 1132), ...protoNumber(2, 12)])),
          ]);
          // A model-less step that only learns its model by merging with a named generation.
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            5,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            3,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3.8 Flash High"),
                ...protoBytes(4, [...protoNumber(2, 100), ...protoText(11, "response")]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => [record.model, record.rateModel]),
        [
          ["gemini-3.7-flash-control", "gemini-3.7-flash"],
          ["gemini-3.8-flash-medium", "gemini-3.8-flash"],
          ["gemini-3.5-flash-high", "gemini-3.5-flash"],
          ["gemini-3.8-flash-high", "gemini-3.8-flash"],
        ],
      );
      const table = parseRateTable({
        "gemini-3.7-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
        "gemini-3.5-flash": { input_cost_per_token: 0.5e-6, output_cost_per_token: 3e-6 },
      });
      const priced = records(result).map((record) => priceUsage(table, record));
      assert.deepStrictEqual(
        priced.map(({ costSource }) => costSource),
        Array(4).fill("modelPriced"),
      );
      for (const [index, expected] of [7.5e-6, 8.25e-6, 6e-6, 75e-6].entries()) {
        assert.closeTo(priced[index]!.costUsd, expected, 1e-12);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prices ACP effort variants at the base model rate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "effort.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          for (const [idx, name] of [
            "gemini-4-argon-high",
            "gemini-4-argon",
            "gemini-3.7-flash-safety-le",
            "gemini-3-flash-agent",
            "gemini-3-flash",
            "gemini-default",
          ].entries()) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(1, protoText(19, name))),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              idx,
              new Uint8Array(protoBytes(9, protoNumber(2, 10 + idx))),
            ]);
          }
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(
        records(result).map(({ model, rateModel }) => [model, rateModel]),
        [
          ["gemini-4-argon-high", "gemini-4-argon"],
          ["gemini-4-argon", undefined],
          ["gemini-3.7-flash-safety-le", "gemini-3.7-flash"],
          ["gemini-3-flash-agent", "gemini-3.5-flash"],
          ["gemini-3-flash", "gemini-3-flash-preview"],
          ["gemini-default", undefined],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("merges Antigravity aliases that bridge previously separate step records", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "bridge.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, [...protoNumber(2, 100), ...protoText(11, "response")])),
          ]);
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            1,
            new Uint8Array(protoBytes(9, [...protoNumber(3, 40), ...protoText(12, "provider")])),
          ]);
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            0,
            new Uint8Array(
              protoBytes(1, [
                ...protoText(19, "Gemini 3 Pro"),
                ...protoBytes(4, [
                  ...protoNumber(2, 50),
                  ...protoNumber(5, 20),
                  ...protoText(11, "response"),
                  ...protoText(12, "provider"),
                ]),
              ]),
            ),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 1);
      assert.deepStrictEqual(read[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationTokens: 0,
        outputTokens: 40,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "merges Antigravity provider and message aliases across configured roots while keeping original ownership",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const roots = [path.join(dir, "first"), path.join(dir, "second")];
        for (const [index, root] of roots.entries()) {
          yield* fileSystem.makeDirectory(root);
          yield* seedDatabase(path.join(root, `session-${index}.db`), (db) =>
            Effect.gen(function* () {
              yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
              for (const identity of [7, 12]) {
                const usage = [
                  ...protoNumber(1, 246),
                  ...protoNumber(2, index === 0 ? 100 : 150),
                  ...protoText(11, `response-${index}-${identity}`),
                  ...protoText(identity, `shared-${identity}`),
                ];
                yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                  identity,
                  new Uint8Array(protoBytes(9, usage)),
                ]);
              }
            }),
          );
        }
        const result = yield* readAntigravityUsage(roots, 0);
        assert.deepStrictEqual(result.errors, []);
        assert.strictEqual(result.files.length, 2);
        assert.strictEqual(result.files[0]?.root, roots[0]);
        assert.strictEqual(result.files[0]?.records.length, 2);
        assert.strictEqual(result.files[1]?.records.length, 0);
        assert.deepStrictEqual(
          result.files[0]?.records.map((record) => record.totals.uncachedInputTokens),
          [150, 150],
        );
        assert.isTrue(result.files[0]?.records.every((record) => record.sessionId === "session-0"));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("upgrades Antigravity fallback timestamps before applying the date window", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      for (const fallback of ["mtime", "trajectory"]) {
        const file = path.join(dir, `${fallback}.db`);
        yield* seedDatabase(file, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            if (fallback === "trajectory") {
              yield* db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
              yield* db.run("INSERT INTO trajectory_metadata_blob VALUES (?)", [
                new Uint8Array(protoBytes(2, protoNumber(1, 1780000200))),
              ]);
            }
            for (const [index, seconds] of [1780000000, 1780000200].entries()) {
              const usage = [...protoNumber(2, 10), ...protoText(11, `${fallback}-${index}`)];
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                index,
                new Uint8Array(protoBytes(9, usage)),
              ]);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                index,
                new Uint8Array(
                  protoBytes(1, [
                    ...protoBytes(4, usage),
                    ...protoBytes(9, protoBytes(4, protoNumber(1, seconds))),
                  ]),
                ),
              ]);
            }
          }),
        );
        yield* fileSystem.utimes(file, 1780000000, 1780000000);
      }
      const result = yield* readAntigravityUsage(dir, 1780000100000);
      assert.deepStrictEqual(result.errors, []);
      const read = records(result);
      assert.strictEqual(read.length, 2);
      assert.deepStrictEqual(
        read.map((record) => record.timestampMs),
        [1780000200000, 1780000200000],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const antigravityGeneration = (responseId: string) =>
    new Uint8Array(
      protoBytes(1, [
        ...protoBytes(4, [
          ...protoNumber(2, 100),
          ...protoNumber(3, 40),
          ...protoText(11, responseId),
        ]),
        ...protoText(19, "Gemini 3 Pro"),
        ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000000))),
      ]),
    );

  it.effect("rereads an Antigravity database when only its WAL changed", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const dir = yield* tempDir;
      const path = pathService.join(dir, "session-1.db");
      const db = yield* openDatabase(path);
      yield* db.exec("PRAGMA journal_mode = WAL");
      yield* db.exec("PRAGMA wal_autocheckpoint = 0");
      yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      const insert = (idx: number, responseId: string) =>
        db.run("INSERT INTO gen_metadata VALUES (?, ?)", [idx, antigravityGeneration(responseId)]);
      yield* insert(0, "r-1");
      const cache = makeAntigravityUsageCache();
      const first = yield* readAntigravityUsage(dir, 0, cache);
      assert.strictEqual(records(first).length, 1);

      const before = yield* Effect.promise(() => NodeFSP.stat(path));
      yield* insert(1, "r-2");
      const after = yield* Effect.promise(() => NodeFSP.stat(path));
      assert.strictEqual(after.size, before.size);
      assert.strictEqual(after.mtimeMs, before.mtimeMs);

      const next = yield* readAntigravityUsage(dir, 0, cache);
      assert.deepStrictEqual(
        records(next).map((record) => record.dedupeKey),
        ["antigravity:11:r-1", "antigravity:11:r-2"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads Antigravity step-only stores, skips index files and reports malformed databases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        // agy 1.5.x keeps this index beside its conversations; it is not a conversation store.
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec(
            "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER)",
          ),
        );
        yield* seedDatabase(path.join(dir, "steps.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...protoNumber(3, 5)];
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, usage),
                ...protoBytes(8, protoNumber(1, 1780000000)),
              ]),
            ]);
          }),
        );
        yield* fileSystem.writeFileString(path.join(dir, "broken.db"), "not a sqlite database");
        const result = yield* readAntigravityUsage(dir, 0);
        assert.deepStrictEqual(result.errors, [path.join(dir, "broken.db")]);
        assert.strictEqual(records(result)[0]?.model, "gemini-2.5-pro");
        assert.strictEqual(records(result)[0]?.totals.outputTokens, 5);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores large values in unused Antigravity protobuf fields", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "large-varint.db"), (db) =>
        Effect.gen(function* () {
          yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          const unusedField = [...protoNumber(99, 0).slice(0, -1), ...Array(9).fill(0xff), 0x01];
          const usage = [...protoNumber(1, 246), ...protoNumber(2, 10), ...unusedField];
          yield* db.run("INSERT INTO steps VALUES (?, ?)", [
            0,
            new Uint8Array(protoBytes(9, usage)),
          ]);
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.strictEqual(records(result)[0]?.totals.uncachedInputTokens, 10);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const stepUsage = (responseId: string) =>
    new Uint8Array(protoBytes(9, [...protoNumber(2, 10), ...protoText(11, responseId)]));

  it.effect("returns Antigravity records in idx order however the rows are stored", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;
      yield* seedDatabase(path.join(dir, "session-1.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 99; idx >= 0; idx--) {
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [idx, stepUsage(`s-${idx}`)]);
          }
          for (const idx of [1, 0]) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              antigravityGeneration(`g-${idx}`),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      const result = yield* readAntigravityUsage(dir, 0);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(
        records(result).map((record) => record.dedupeKey),
        [
          ...Array.from({ length: 100 }, (_, idx) => `antigravity:11:s-${idx}`),
          "antigravity:11:g-0",
          "antigravity:11:g-1",
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds Antigravity metadata probes to four concurrent entries while preserving sorted depth-first order, symlink exclusion and partial errors",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* tempDir;
        const subDir = path.join(dir, "a-dir");
        yield* liveFs.makeDirectory(subDir);
        const seedStep = (filePath: string, responseId: string, inputTokens: number) =>
          seedDatabase(filePath, (db) =>
            Effect.gen(function* () {
              yield* db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
              const usage = [
                ...protoNumber(1, 246),
                ...protoNumber(2, inputTokens),
                ...protoText(11, responseId),
              ];
              yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                0,
                new Uint8Array(protoBytes(9, usage)),
              ]);
            }),
          );

        const nestedDb = path.join(subDir, "01.db");
        yield* seedStep(nestedDb, "shared-r", 100);
        yield* seedStep(path.join(dir, "b-01.db"), "shared-r", 150);
        yield* seedStep(path.join(dir, "b-02.db"), "r-02", 20);
        yield* seedStep(path.join(dir, "b-03.db"), "r-03", 30);
        yield* liveFs.writeFileString(path.join(dir, "b-04.db"), "not sqlite");
        yield* seedStep(path.join(dir, "b-05.db"), "r-05", 50);
        yield* seedStep(path.join(dir, "b-06.db"), "r-06", 60);
        const fileSymlink = path.join(dir, "c-link.db");
        yield* liveFs.writeFileString(fileSymlink, "placeholder");
        const dirJunction = path.join(dir, "d-link-dir");
        yield* Effect.promise(() => NodeFSP.symlink(subDir, dirJunction, "junction"));

        let inFlight = 0;
        let maxInFlight = 0;
        let entered = 0;
        let reachedConcurrency = yield* Deferred.make<void>();
        const statCalledPaths = new Set<string>();
        const readLinkCalledPaths = new Set<string>();
        const holdFirst = yield* Deferred.make<void>();
        let enableReverseGate = false;

        const cache = makeAntigravityUsageCache({
          probeLstat: (target) =>
            Effect.gen(function* () {
              const track = path.dirname(target) === dir;
              if (!track) {
                return yield* Effect.promise(() => NodeFSP.lstat(target, { bigint: true }));
              }
              const ticket = entered;
              entered += 1;
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              return yield* Effect.gen(function* () {
                if (inFlight === 4) {
                  yield* Deferred.succeed(reachedConcurrency, undefined);
                }
                if (ticket < 4) {
                  yield* Deferred.await(reachedConcurrency);
                }
                if (enableReverseGate) {
                  if (target === path.join(dir, "b-03.db")) {
                    yield* Deferred.succeed(holdFirst, undefined);
                  } else if (target === path.join(dir, "b-01.db")) {
                    yield* Deferred.await(holdFirst);
                  }
                }
                const stat = yield* Effect.promise(() => NodeFSP.lstat(target, { bigint: true }));
                if (target === fileSymlink) {
                  return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                    isSymbolicLink: () => true,
                    isFile: () => false,
                    isDirectory: () => false,
                  });
                }
                return stat;
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inFlight -= 1;
                  }),
                ),
              );
            }),
        });

        const instrumentedFs = FileSystem.FileSystem.of({
          ...liveFs,
          readLink: (target) => {
            readLinkCalledPaths.add(target);
            return liveFs.readLink(target);
          },
          stat: (target) => {
            statCalledPaths.add(target);
            return liveFs.stat(target);
          },
        });

        const first = yield* readAntigravityUsage(dir, 0, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, instrumentedFs),
        );
        assert.strictEqual(maxInFlight, 4);
        assert.strictEqual(statCalledPaths.size, 0);
        assert.strictEqual(readLinkCalledPaths.size, 0);
        assert.deepStrictEqual(first.errors, [path.join(dir, "b-04.db")]);
        assert.deepStrictEqual(
          first.files.map((file) => path.relative(dir, file.path)),
          [path.join("a-dir", "01.db"), "b-01.db", "b-02.db", "b-03.db", "b-05.db", "b-06.db"],
        );
        assert.strictEqual(first.files[0]?.records.length, 1);
        assert.strictEqual(first.files[0]?.records[0]?.totals.uncachedInputTokens, 150);
        assert.strictEqual(first.files[0]?.records[0]?.sessionId, "01");
        assert.strictEqual(first.files[1]?.records.length, 0);

        // Warm cached run with out-of-order metadata completion preserves identical ordering and ownership.
        inFlight = 0;
        maxInFlight = 0;
        entered = 0;
        reachedConcurrency = yield* Deferred.make<void>();
        enableReverseGate = true;
        const second = yield* readAntigravityUsage(dir, 0, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, instrumentedFs),
        );
        assert.strictEqual(maxInFlight, 4);
        assert.deepStrictEqual(second, first);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses persisted per-DB cache across fresh instances without mutating DBs or leaking prompts",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dir = path.join(root, "conversations");
        const cacheDir = path.join(root, "state");
        const persistPath = path.join(cacheDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        yield* fileSystem.makeDirectory(dir);
        const secretPrompt = "PRIVATE_USER_PROMPT_NEVER_PERSIST_IN_CACHE";
        const dbPath = path.join(dir, "session-1.db");
        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            const generationWithPrompt = protoBytes(1, [
              ...protoBytes(4, [
                ...protoNumber(2, 120),
                ...protoNumber(3, 45),
                ...protoText(11, "resp-1"),
              ]),
              ...protoText(19, "Gemini 3 Pro"),
              ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000000))),
              ...protoText(50, secretPrompt),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(generationWithPrompt),
            ]);
          }),
        );
        yield* seedDatabase(path.join(dir, "conversation_summaries.db"), (db) =>
          db.exec("CREATE TABLE conversation_summaries (id TEXT PRIMARY KEY)"),
        );

        const decodedCold: string[] = [];
        const cache1 = makeAntigravityUsageCache({
          persistPath,
          onDecode: (file) => decodedCold.push(file),
        });
        const beforeStat = yield* Effect.promise(() => NodeFSP.stat(dbPath, { bigint: true }));
        const first = yield* readAntigravityUsage(dir, 0, cache1);
        assert.deepStrictEqual(first.errors, []);
        assert.strictEqual(decodedCold.length, 2);
        assert.strictEqual(records(first).length, 1);

        // Cache manifest and shards must not leak prompt text and must leave no temp directories behind.
        const persistedRaw = yield* fileSystem.readFileString(persistPath);
        assert.isFalse(persistedRaw.includes(secretPrompt));
        const shardsDirName = `${ANTIGRAVITY_USAGE_DB_CACHE_FILE}.shards`;
        const cacheDirEntries = (yield* fileSystem.readDirectory(cacheDir)).toSorted();
        assert.deepStrictEqual(cacheDirEntries, [ANTIGRAVITY_USAGE_DB_CACHE_FILE, shardsDirName]);
        const shardFiles = yield* fileSystem.readDirectory(path.join(cacheDir, shardsDirName));
        assert.strictEqual(shardFiles.length, 1);
        assert.isTrue(shardFiles.every((name) => /^shard-[0-9a-f]{2}\.json$/.test(name)));
        for (const shardFile of shardFiles) {
          const shardRaw = yield* fileSystem.readFileString(
            path.join(cacheDir, shardsDirName, shardFile),
          );
          assert.isFalse(shardRaw.includes(secretPrompt));
        }

        // Independent restart cache instance must hit disk cache with zero SQLite decodes.
        const decodedWarm: string[] = [];
        const cache2 = makeAntigravityUsageCache({
          persistPath,
          onDecode: (file) => decodedWarm.push(file),
        });
        const second = yield* readAntigravityUsage(dir, 0, cache2);
        const filtered = yield* readAntigravityUsage(dir, 1780000000001, cache2);
        const afterStat = yield* Effect.promise(() => NodeFSP.stat(dbPath, { bigint: true }));
        assert.deepStrictEqual(decodedWarm, []);
        assert.deepStrictEqual(second, first);
        assert.deepStrictEqual(records(filtered), []);
        assert.strictEqual(afterStat.ino, beforeStat.ino);
        assert.strictEqual(afterStat.size, beforeStat.size);
        assert.strictEqual(afterStat.mtimeNs, beforeStat.mtimeNs);
        assert.strictEqual(afterStat.ctimeNs, beforeStat.ctimeNs);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "treats absent and zero-byte WAL equivalently, stays warm across non-empty WAL restarts, and invalidates on WAL writes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dir = path.join(root, "conversations");
        const persistPath = path.join(root, "state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        yield* fileSystem.makeDirectory(dir);
        const dbPath = path.join(dir, "wal-session.db");
        const walPath = `${dbPath}-wal`;

        const db = yield* openDatabase(dbPath);
        yield* db.exec("PRAGMA journal_mode = WAL");
        yield* db.exec("PRAGMA wal_autocheckpoint = 0");
        yield* db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, antigravityGeneration("r-1")]);
        yield* db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

        const emptyWalStat = yield* Effect.promise(() => NodeFSP.stat(walPath, { bigint: true }));
        assert.strictEqual(emptyWalStat.size, 0n);

        // Cold decode with a zero-byte WAL.
        const decoded1: string[] = [];
        const first = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath, onDecode: (file) => decoded1.push(file) }),
        );
        assert.strictEqual(decoded1.length, 1);
        assert.deepStrictEqual(
          records(first).map((record) => record.dedupeKey),
          ["antigravity:11:r-1"],
        );

        // Touching the empty WAL's timestamps must not invalidate the cached DB on restart.
        yield* fileSystem.utimes(walPath, 1780000500, 1780000500);
        const decoded2: string[] = [];
        const second = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath, onDecode: (file) => decoded2.push(file) }),
        );
        assert.deepStrictEqual(decoded2, []);
        assert.deepStrictEqual(second, first);

        // Writing a new row into the WAL (non-empty WAL, main DB unchanged) must invalidate.
        const mainBefore = yield* Effect.promise(() => NodeFSP.stat(dbPath, { bigint: true }));
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [1, antigravityGeneration("r-2")]);
        const mainAfter = yield* Effect.promise(() => NodeFSP.stat(dbPath, { bigint: true }));
        const nonEmptyWalStat = yield* Effect.promise(() =>
          NodeFSP.stat(walPath, { bigint: true }),
        );
        assert.strictEqual(mainAfter.size, mainBefore.size);
        assert.strictEqual(mainAfter.mtimeNs, mainBefore.mtimeNs);
        assert.isTrue(nonEmptyWalStat.size > 0n);

        const decoded3: string[] = [];
        const third = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath, onDecode: (file) => decoded3.push(file) }),
        );
        assert.strictEqual(decoded3.length, 1);
        assert.deepStrictEqual(
          records(third).map((record) => record.dedupeKey),
          ["antigravity:11:r-1", "antigravity:11:r-2"],
        );

        // Fresh restart with the same unchanged non-empty WAL must hit cache without re-decoding
        // even when Windows read-only SELECT bumped WAL ctime during the previous cold decode.
        const decoded4: string[] = [];
        const fourth = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath, onDecode: (file) => decoded4.push(file) }),
        );
        assert.deepStrictEqual(decoded4, []);
        assert.deepStrictEqual(fourth, third);

        // A subsequent real WAL write must still invalidate and return all three rows.
        yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [2, antigravityGeneration("r-3")]);
        const decoded5: string[] = [];
        const fifth = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath, onDecode: (file) => decoded5.push(file) }),
        );
        assert.strictEqual(decoded5.length, 1);
        assert.deepStrictEqual(
          records(fifth).map((record) => record.dedupeKey),
          ["antigravity:11:r-1", "antigravity:11:r-2", "antigravity:11:r-3"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "invalidates replaced DBs and fails safe on corrupt or unwritable persisted caches",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dir = path.join(root, "conversations");
        const persistPath = path.join(root, "state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        yield* fileSystem.makeDirectory(dir);
        const dbPath = path.join(dir, "replaceable.db");
        const replacementPath = path.join(root, "replacement.db");

        yield* seedDatabase(dbPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              antigravityGeneration("orig-1"),
            ]);
          }),
        );
        const first = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({ persistPath }),
        );
        assert.deepStrictEqual(
          records(first).map((record) => record.dedupeKey),
          ["antigravity:11:orig-1"],
        );

        // Replace the DB file at the same path with a newly created file of matching length.
        yield* seedDatabase(replacementPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              antigravityGeneration("repl-2"),
            ]);
          }),
        );
        yield* fileSystem.rename(replacementPath, dbPath);
        const decodedAfterReplace: string[] = [];
        const replaced = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedAfterReplace.push(file),
          }),
        );
        assert.strictEqual(decodedAfterReplace.length, 1);
        assert.deepStrictEqual(
          records(replaced).map((record) => record.dedupeKey),
          ["antigravity:11:repl-2"],
        );

        // Corrupt JSON cache recovers cleanly and rewrites valid cache.
        yield* fileSystem.writeFileString(persistPath, "{corrupt json");
        const decodedAfterCorrupt: string[] = [];
        const recovered = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedAfterCorrupt.push(file),
          }),
        );
        assert.strictEqual(decodedAfterCorrupt.length, 1);
        assert.deepStrictEqual(recovered, replaced);

        // Wrong schema version recovers cleanly.
        yield* fileSystem.writeFileString(
          persistPath,
          JSON.stringify({ version: 999, entries: {} }),
        );
        const decodedAfterVersion: string[] = [];
        const recoveredVersion = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedAfterVersion.push(file),
          }),
        );
        assert.strictEqual(decodedAfterVersion.length, 1);
        assert.deepStrictEqual(recoveredVersion, replaced);

        // Unwritable persist path (parent is a regular file) never fails usage reads.
        const blockingFile = path.join(root, "not-a-directory");
        yield* fileSystem.writeFileString(blockingFile, "blocker");
        const unwritableResult = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath: path.join(blockingFile, ANTIGRAVITY_USAGE_DB_CACHE_FILE),
          }),
        );
        assert.deepStrictEqual(unwritableResult.errors, []);
        assert.deepStrictEqual(unwritableResult, replaced);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "coalesces overlapping AntigravityUsage scans, reuses stateDir cache across service restarts, and isolates accounts",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const stateDir = path.join(root, "state");
        const homeDir = path.join(root, "home");
        const acctADir = path.join(root, "acct-a");
        const acctAConversations = path.join(acctADir, "conversations");
        const acctBDir = path.join(root, "acct-b");
        const acctBConversations = path.join(acctBDir, "conversations");
        yield* liveFs.makeDirectory(stateDir, { recursive: true });
        yield* liveFs.makeDirectory(homeDir, { recursive: true });
        yield* liveFs.makeDirectory(acctAConversations, { recursive: true });
        yield* liveFs.makeDirectory(acctBConversations, { recursive: true });

        // Account A has two timestamped records and teaches custom model id 9101.
        yield* seedDatabase(path.join(acctAConversations, "a-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 9101),
                  ...protoText(19, "Gemini 9.5 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 9101),
                    ...protoNumber(2, 100),
                    ...protoText(11, "a-old"),
                  ]),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000000))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              1,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 9101),
                  ...protoText(19, "Gemini 9.5 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 9101),
                    ...protoNumber(2, 200),
                    ...protoText(11, "a-new"),
                  ]),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000200))),
                ]),
              ),
            ]);
          }),
        );

        // Account B uses model id 9101 without naming it; Account A's model must never leak into B.
        yield* seedDatabase(path.join(acctBConversations, "b-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 50),
                  ...protoText(11, "b-only"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000200)),
              ]),
            ]);
          }),
        );

        const acctAInstances = [
          {
            instanceId: ProviderInstanceId.make("acct-a"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: acctADir },
            configured: false,
          },
        ] as const;
        const acctBInstances = [
          {
            instanceId: ProviderInstanceId.make("acct-b"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: acctBDir },
            configured: false,
          },
        ] as const;

        const baseEnvLayer = (fs: FileSystem.FileSystem, targetStateDir = stateDir) =>
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, fs),
            Layer.succeed(Path.Path, path),
            Digest.layerWebCrypto,
            Layer.succeed(HostProcess.HomeDirectory, homeDir),
            Layer.mock(ProviderHost.ProviderHost)({
              paths: {
                cwd: root,
                baseDir: root,
                stateDir: targetStateDir,
                providerStatusCacheDir: path.join(targetStateDir, "status"),
                attachmentsDir: path.join(targetStateDir, "attachments"),
              },
              settings: {
                get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              resolveAttachmentPath: () => null,
            }),
          );

        // 1. Overlapping concurrent scans for different time windows decode each DB only once.
        const firstScanEntered = yield* Deferred.make<void>();
        const secondScanJoined = yield* Deferred.make<void>();
        const releaseFirstScan = yield* Deferred.make<void>();
        let existsCalls = 0;
        let gatedOnce = false;
        const canonicalAcctAConversations = yield* liveFs.realPath(acctAConversations);
        const overlappingFs = FileSystem.FileSystem.of({
          ...liveFs,
          exists: (target) =>
            Effect.gen(function* () {
              const result = yield* liveFs.exists(target);
              if (target === canonicalAcctAConversations || target === acctAConversations) {
                existsCalls += 1;
                if (existsCalls === 2) {
                  yield* Deferred.succeed(secondScanJoined, undefined);
                }
              }
              return result;
            }),
          readDirectory: (target) =>
            Effect.gen(function* () {
              if (
                !gatedOnce &&
                (target === canonicalAcctAConversations || target === acctAConversations)
              ) {
                gatedOnce = true;
                yield* Deferred.succeed(firstScanEntered, undefined);
                yield* Deferred.await(releaseFirstScan);
              }
              return yield* liveFs.readDirectory(target);
            }),
        });

        const decodedFirstInstance: string[] = [];
        const [scanAll, scanRecent] = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedFirstInstance.push(file),
              }).pipe(Layer.provide(baseEnvLayer(overlappingFs))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            const fiberAll = yield* Effect.forkChild(
              usage.scan({ instances: acctAInstances, windowStartMs: 0 }),
            );
            yield* Deferred.await(firstScanEntered);
            const fiberRecent = yield* Effect.forkChild(
              usage.scan({ instances: acctAInstances, windowStartMs: 1780000100000 }),
            );
            yield* Deferred.await(secondScanJoined);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(releaseFirstScan, undefined);
            return [yield* Fiber.join(fiberAll), yield* Fiber.join(fiberRecent)] as const;
          }),
        );
        assert.strictEqual(decodedFirstInstance.length, 1);
        assert.deepStrictEqual(
          scanAll
            .flatMap((entry) => entry.files ?? [])
            .flatMap((file) => file.records.map((r) => r.dedupeKey)),
          ["antigravity:11:a-old", "antigravity:11:a-new"],
        );
        assert.deepStrictEqual(
          scanRecent
            .flatMap((entry) => entry.files ?? [])
            .flatMap((file) => file.records.map((r) => r.dedupeKey)),
          ["antigravity:11:a-new"],
        );

        // 2. Independent service restart reuses persisted stateDir cache with zero decodes,
        // and scanning Account B keeps accounts isolated without pruning Account A's cache.
        const decodedRestartA: string[] = [];
        const restartScanA = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedRestartA.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({ instances: acctAInstances, windowStartMs: 0 });
          }),
        );
        assert.deepStrictEqual(decodedRestartA, []);
        assert.deepStrictEqual(restartScanA, scanAll);

        const decodedRestartB: string[] = [];
        const restartScanB = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedRestartB.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({ instances: acctBInstances, windowStartMs: 0 });
          }),
        );
        assert.strictEqual(decodedRestartB.length, 1);
        assert.deepStrictEqual(
          restartScanB
            .flatMap((entry) => entry.files ?? [])
            .flatMap((file) => file.records.map((r) => [r.dedupeKey, r.model])),
          [["antigravity:11:b-only", "antigravity-model-9101"]],
        );

        // 3. Account A still hits persisted cache after Account B was scanned in an independent restart.
        const decodedAfterB: string[] = [];
        const scanAAfterB = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedAfterB.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({ instances: acctAInstances, windowStartMs: 0 });
          }),
        );
        assert.deepStrictEqual(decodedAfterB, []);
        assert.deepStrictEqual(scanAAfterB, scanAll);

        // 4. Combined persisted scan of A + B reuses cache with zero decodes and keeps learned models isolated.
        const decodedCombinedPersisted: string[] = [];
        const combinedPersisted = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedCombinedPersisted.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({
              instances: [...acctAInstances, ...acctBInstances],
              windowStartMs: 0,
            });
          }),
        );
        assert.deepStrictEqual(decodedCombinedPersisted, []);
        assert.deepStrictEqual(
          combinedPersisted
            .flatMap((entry) => entry.files ?? [])
            .flatMap((file) => file.records.map((r) => [r.dedupeKey, r.model])),
          [
            ["antigravity:11:a-old", "gemini-9.5-pro"],
            ["antigravity:11:a-new", "gemini-9.5-pro"],
            ["antigravity:11:b-only", "antigravity-model-9101"],
          ],
        );

        // 5. Combined configured-instance cold and persisted scans share learning within an account, never across accounts.
        const coldStateDir = path.join(root, "state-cold");
        yield* liveFs.makeDirectory(coldStateDir, { recursive: true });
        const acctAProfileDirs = yield* resolveAntigravityInstanceDirectories(
          coldStateDir,
          ProviderInstanceId.make("acct-a"),
        ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provideService(Path.Path, path));
        const acctBProfileDirs = yield* resolveAntigravityInstanceDirectories(
          coldStateDir,
          ProviderInstanceId.make("acct-b"),
        ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provideService(Path.Path, path));
        const acctAProfileConversations = path.join(
          acctAProfileDirs.profile,
          "antigravity-acp",
          "conversations",
        );
        const acctBProfileConversations = path.join(
          acctBProfileDirs.profile,
          "antigravity-acp",
          "conversations",
        );
        yield* liveFs.makeDirectory(acctAProfileConversations, { recursive: true });
        yield* liveFs.makeDirectory(acctBProfileConversations, { recursive: true });
        yield* seedDatabase(path.join(acctAProfileConversations, "a-profile.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 75),
                  ...protoText(11, "a-profile"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000200)),
              ]),
            ]);
          }),
        );
        yield* seedDatabase(path.join(acctBProfileConversations, "b-profile.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 60),
                  ...protoText(11, "b-profile"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000200)),
              ]),
            ]);
          }),
        );
        const configuredCombinedInstances = [
          {
            instanceId: ProviderInstanceId.make("acct-a"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: acctADir },
            configured: true,
          },
          {
            instanceId: ProviderInstanceId.make("acct-b"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: acctBDir },
            configured: true,
          },
        ] as const;
        const expectedConfiguredRecords = [
          ["antigravity:11:a-old", "gemini-9.5-pro"],
          ["antigravity:11:a-new", "gemini-9.5-pro"],
          ["antigravity:11:b-only", "antigravity-model-9101"],
          ["antigravity:11:a-profile", "gemini-9.5-pro"],
          ["antigravity:11:b-profile", "antigravity-model-9101"],
        ];

        const decodedConfiguredCold: string[] = [];
        const configuredCold = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedConfiguredCold.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs, coldStateDir))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({
              instances: configuredCombinedInstances,
              windowStartMs: 0,
            });
          }),
        );
        assert.strictEqual(decodedConfiguredCold.length, 4);
        assert.deepStrictEqual(
          configuredCold
            .flatMap((entry) => entry.files ?? [])
            .flatMap((file) => file.records.map((r) => [r.dedupeKey, r.model])),
          expectedConfiguredRecords,
        );

        const decodedConfiguredPersisted: string[] = [];
        const configuredPersisted = yield* Effect.scoped(
          Effect.gen(function* () {
            const serviceCtx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedConfiguredPersisted.push(file),
              }).pipe(Layer.provide(baseEnvLayer(liveFs, coldStateDir))),
            );
            const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
            return yield* usage.scan({
              instances: configuredCombinedInstances,
              windowStartMs: 0,
            });
          }),
        );
        assert.deepStrictEqual(decodedConfiguredPersisted, []);
        assert.deepStrictEqual(configuredPersisted, configuredCold);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "isolates nested configured roots in both orders (cold and persisted) while preserving subfolder learning and dedup",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dirA = path.join(root, "acct-a");
        const subA = path.join(dirA, "sub");
        const dirB = path.join(dirA, "acct-b");
        const subB = path.join(dirB, "sub");
        const deepNestedBase = path.join(dirA, "nested");
        const dirC = path.join(deepNestedBase, "acct-c");
        yield* liveFs.makeDirectory(subA, { recursive: true });
        yield* liveFs.makeDirectory(subB, { recursive: true });
        yield* liveFs.makeDirectory(dirC, { recursive: true });

        // Root A teaches model 9101 and includes a shared dedupe record.
        yield* seedDatabase(path.join(dirA, "a-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 9101),
                  ...protoText(19, "Gemini 9.5 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 9101),
                    ...protoNumber(2, 100),
                    ...protoText(11, "a-root"),
                  ]),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000100))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 246),
                  ...protoNumber(2, 100),
                  ...protoText(11, "shared-dedup"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000100)),
              ]),
            ]);
          }),
        );

        // Normal subfolder inside A must still learn A's 9101 and never learn B's 9102.
        yield* seedDatabase(path.join(subA, "a-sub.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 40),
                  ...protoText(11, "a-sub-9101"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000150)),
              ]),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9102),
                  ...protoNumber(2, 45),
                  ...protoText(11, "a-sub-9102"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000160)),
              ]),
            ]);
          }),
        );

        // Configured root B nested directly inside A: uses 9101 without naming it, teaches 9102,
        // and carries a higher-token copy of shared-dedup.
        yield* seedDatabase(path.join(dirB, "b-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 50),
                  ...protoText(11, "b-only"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000200)),
              ]),
            ]);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              new Uint8Array(
                protoBytes(1, [
                  ...protoNumber(3, 9102),
                  ...protoText(19, "Gemini 9.6 Pro"),
                  ...protoBytes(4, [
                    ...protoNumber(1, 9102),
                    ...protoNumber(2, 30),
                    ...protoText(11, "b-teaches"),
                  ]),
                  ...protoBytes(9, protoBytes(4, protoNumber(1, 1780000210))),
                ]),
              ),
            ]);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              1,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 246),
                  ...protoNumber(2, 150),
                  ...protoText(11, "shared-dedup"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000220)),
              ]),
            ]);
          }),
        );

        // Normal subfolder inside B must still learn B's 9102.
        yield* seedDatabase(path.join(subB, "b-sub.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9102),
                  ...protoNumber(2, 25),
                  ...protoText(11, "b-sub-9102"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000230)),
              ]),
            ]);
          }),
        );

        // Configured root C nested two levels inside A under a non-root directory.
        yield* seedDatabase(path.join(dirC, "c-1.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO steps VALUES (?, ?)", [
              0,
              new Uint8Array([
                ...protoBytes(9, [
                  ...protoNumber(1, 9101),
                  ...protoNumber(2, 60),
                  ...protoText(11, "c-only"),
                ]),
                ...protoBytes(8, protoNumber(1, 1780000240)),
              ]),
            ]);
          }),
        );

        const scopeA = { directory: dirA, modelScope: "acct-a" } as const;
        const scopeB = { directory: dirB, modelScope: "acct-b" } as const;
        const scopeC = { directory: dirC, modelScope: "acct-c" } as const;

        const assertExpectedResult = (
          result: Effect.Success<ReturnType<typeof readAntigravityUsage>>,
        ) => {
          assert.deepStrictEqual(result.errors, []);
          const byDedupeKey = new Map(
            result.files.flatMap((file) =>
              file.records.map((record) => [record.dedupeKey, { fileRoot: file.root, record }]),
            ),
          );
          assert.strictEqual(byDedupeKey.size, 8);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:a-root")?.record.model,
            "gemini-9.5-pro",
          );
          assert.strictEqual(byDedupeKey.get("antigravity:11:a-root")?.fileRoot, dirA);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:a-sub-9101")?.record.model,
            "gemini-9.5-pro",
          );
          assert.strictEqual(byDedupeKey.get("antigravity:11:a-sub-9101")?.fileRoot, dirA);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:a-sub-9102")?.record.model,
            "antigravity-model-9102",
          );
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:b-only")?.record.model,
            "antigravity-model-9101",
          );
          assert.strictEqual(byDedupeKey.get("antigravity:11:b-only")?.fileRoot, dirB);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:b-teaches")?.record.model,
            "gemini-9.6-pro",
          );
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:b-sub-9102")?.record.model,
            "gemini-9.6-pro",
          );
          assert.strictEqual(byDedupeKey.get("antigravity:11:b-sub-9102")?.fileRoot, dirB);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:c-only")?.record.model,
            "antigravity-model-9101",
          );
          assert.strictEqual(byDedupeKey.get("antigravity:11:c-only")?.fileRoot, dirC);
          assert.strictEqual(
            byDedupeKey.get("antigravity:11:shared-dedup")?.record.totals.uncachedInputTokens,
            150,
          );
        };

        // Order 1: parent-first [A, B, C] (cold, then persisted restart).
        const persistParentFirst = path.join(root, "cache-parent-first.json");
        const decodedParentFirstCold: string[] = [];
        const parentFirstCold = yield* readAntigravityUsage(
          [scopeA, scopeB, scopeC],
          0,
          makeAntigravityUsageCache({
            persistPath: persistParentFirst,
            onDecode: (file) => decodedParentFirstCold.push(file),
          }),
        );
        assert.strictEqual(decodedParentFirstCold.length, 5);
        assertExpectedResult(parentFirstCold);

        const decodedParentFirstPersisted: string[] = [];
        const parentFirstPersisted = yield* readAntigravityUsage(
          [scopeA, scopeB, scopeC],
          0,
          makeAntigravityUsageCache({
            persistPath: persistParentFirst,
            onDecode: (file) => decodedParentFirstPersisted.push(file),
          }),
        );
        assert.deepStrictEqual(decodedParentFirstPersisted, []);
        assert.deepStrictEqual(parentFirstPersisted, parentFirstCold);

        // Order 2: child-first [C, B, A] (cold, then persisted restart).
        const persistChildFirst = path.join(root, "cache-child-first.json");
        const decodedChildFirstCold: string[] = [];
        const childFirstCold = yield* readAntigravityUsage(
          [scopeC, scopeB, scopeA],
          0,
          makeAntigravityUsageCache({
            persistPath: persistChildFirst,
            onDecode: (file) => decodedChildFirstCold.push(file),
          }),
        );
        assert.strictEqual(decodedChildFirstCold.length, 5);
        assertExpectedResult(childFirstCold);

        const decodedChildFirstPersisted: string[] = [];
        const childFirstPersisted = yield* readAntigravityUsage(
          [scopeC, scopeB, scopeA],
          0,
          makeAntigravityUsageCache({
            persistPath: persistChildFirst,
            onDecode: (file) => decodedChildFirstPersisted.push(file),
          }),
        );
        assert.deepStrictEqual(decodedChildFirstPersisted, []);
        assert.deepStrictEqual(childFirstPersisted, childFirstCold);

        // Also verify nested configured accounts end-to-end through AntigravityUsage.scan in both orders.
        const svcHome = path.join(root, "svc-home");
        yield* liveFs.makeDirectory(svcHome, { recursive: true });
        const makeSvcEnvLayer = (targetStateDir: string) =>
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, liveFs),
            Layer.succeed(Path.Path, path),
            Digest.layerWebCrypto,
            Layer.succeed(HostProcess.HomeDirectory, svcHome),
            Layer.mock(ProviderHost.ProviderHost)({
              paths: {
                cwd: root,
                baseDir: root,
                stateDir: targetStateDir,
                providerStatusCacheDir: path.join(targetStateDir, "status"),
                attachmentsDir: path.join(targetStateDir, "attachments"),
              },
              settings: {
                get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              resolveAttachmentPath: () => null,
            }),
          );
        const svcInstanceA = {
          instanceId: ProviderInstanceId.make("nested-a"),
          config: undefined,
          environment: { ANTIGRAVITY_DATA_DIR: dirA },
          configured: false,
        } as const;
        const svcInstanceB = {
          instanceId: ProviderInstanceId.make("nested-b"),
          config: undefined,
          environment: { ANTIGRAVITY_DATA_DIR: dirB },
          configured: false,
        } as const;
        const svcInstanceC = {
          instanceId: ProviderInstanceId.make("nested-c"),
          config: undefined,
          environment: { ANTIGRAVITY_DATA_DIR: dirC },
          configured: false,
        } as const;
        for (const [label, instances] of [
          ["parent-first", [svcInstanceA, svcInstanceB, svcInstanceC]],
          ["child-first", [svcInstanceC, svcInstanceB, svcInstanceA]],
        ] as const) {
          const svcStateDir = path.join(root, `svc-state-${label}`);
          yield* liveFs.makeDirectory(svcStateDir, { recursive: true });
          const decodedCold: string[] = [];
          const coldScan = yield* Effect.scoped(
            Effect.gen(function* () {
              const serviceCtx = yield* Layer.build(
                AntigravityUsage.makeLayer({
                  onDecode: (file) => decodedCold.push(file),
                }).pipe(Layer.provide(makeSvcEnvLayer(svcStateDir))),
              );
              const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
              return yield* usage.scan({ instances, windowStartMs: 0 });
            }),
          );
          assert.strictEqual(decodedCold.length, 5);
          const coldByKey = new Map(
            coldScan.flatMap((entry) =>
              (entry.files ?? []).flatMap((file) =>
                file.records.map((record) => [record.dedupeKey, record.model]),
              ),
            ),
          );
          assert.strictEqual(coldByKey.get("antigravity:11:a-root"), "gemini-9.5-pro");
          assert.strictEqual(coldByKey.get("antigravity:11:a-sub-9101"), "gemini-9.5-pro");
          assert.strictEqual(coldByKey.get("antigravity:11:a-sub-9102"), "antigravity-model-9102");
          assert.strictEqual(coldByKey.get("antigravity:11:b-only"), "antigravity-model-9101");
          assert.strictEqual(coldByKey.get("antigravity:11:b-sub-9102"), "gemini-9.6-pro");
          assert.strictEqual(coldByKey.get("antigravity:11:c-only"), "antigravity-model-9101");

          const decodedPersisted: string[] = [];
          const persistedScan = yield* Effect.scoped(
            Effect.gen(function* () {
              const serviceCtx = yield* Layer.build(
                AntigravityUsage.makeLayer({
                  onDecode: (file) => decodedPersisted.push(file),
                }).pipe(Layer.provide(makeSvcEnvLayer(svcStateDir))),
              );
              const usage = Context.get(serviceCtx, AntigravityUsage.AntigravityUsage);
              return yield* usage.scan({ instances, windowStartMs: 0 });
            }),
          );
          assert.deepStrictEqual(decodedPersisted, []);
          assert.deepStrictEqual(persistedScan, coldScan);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  const paddedGeneration = (
    responseId: string,
    timestampSec: number,
    inputTokens: number,
    padBytes: number,
  ) => {
    const inner = [
      ...protoBytes(4, [
        ...protoNumber(2, inputTokens),
        ...protoNumber(3, 40),
        ...protoText(11, responseId),
      ]),
      ...protoText(19, "Gemini 3 Pro"),
      ...protoBytes(9, protoBytes(4, protoNumber(1, timestampSec))),
    ];
    if (padBytes === 0) return new Uint8Array(protoBytes(1, inner));
    const padHeader = protoNumber(50, padBytes);
    padHeader[0] = padHeader[0]! + 2;
    const innerBuf = new Uint8Array(inner.length + padHeader.length + padBytes);
    innerBuf.set(inner, 0);
    innerBuf.set(padHeader, inner.length);
    innerBuf.fill(0x78, inner.length + padHeader.length);
    const rootHeader = protoNumber(1, innerBuf.length);
    rootHeader[0] = rootHeader[0]! + 2;
    const out = new Uint8Array(rootHeader.length + innerBuf.length);
    out.set(rootHeader, 0);
    out.set(innerBuf, rootHeader.length);
    return out;
  };

  it.effect("pages generation metadata in 16-row chunks with a 4 MiB byte guard", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dir = yield* tempDir;

      // 35 small generation rows -> ceil(35 / 16) = 3 pages.
      yield* seedDatabase(path.join(dir, "small-pages.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 0; idx < 35; idx++) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              paddedGeneration(`s-${idx}`, 1780000000 + idx, 100 + idx, 0),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      let smallStats: AntigravityScanStats | undefined;
      const smallRes = yield* readAntigravityUsage(
        dir,
        0,
        makeAntigravityUsageCache({
          onStats: (stats) => {
            smallStats = stats;
          },
        }),
      );
      assert.deepStrictEqual(smallRes.errors, []);
      assert.strictEqual(records(smallRes).length, 35);
      assert.strictEqual(smallStats?.generationRowsListed, 35);
      assert.strictEqual(smallStats?.generationRowsDecoded, 35);
      assert.strictEqual(smallStats?.generationPages, 3);

      // 5 x 1.5 MiB rows plus one 4.5 MiB oversized row -> [2, 2, 1, 1] = 4 pages under 4 MiB guard.
      const largeDir = yield* tempDir;
      yield* seedDatabase(path.join(largeDir, "large-pages.db"), (db) =>
        Effect.gen(function* () {
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 0; idx < 5; idx++) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              paddedGeneration(`l-${idx}`, 1780000000 + idx, 200 + idx, 1_572_864),
            ]);
          }
          yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            5,
            paddedGeneration("l-oversized", 1780000010, 500, 4_718_592),
          ]);
          yield* db.exec("COMMIT");
        }),
      );
      let largeStats: AntigravityScanStats | undefined;
      const largeRes = yield* readAntigravityUsage(
        largeDir,
        0,
        makeAntigravityUsageCache({
          onStats: (stats) => {
            largeStats = stats;
          },
        }),
      );
      assert.deepStrictEqual(largeRes.errors, []);
      assert.strictEqual(records(largeRes).length, 6);
      assert.strictEqual(largeStats?.generationRowsDecoded, 6);
      assert.strictEqual(largeStats?.generationPages, 4);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "validates DB and WAL changes before rowid reuse and catches same-length mutable-row edits",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;

        // 1. Standard table without an update column must invalidate rowids on any WAL write,
        // catching same-length in-place UPDATEs.
        const noUpdateDir = path.join(root, "no-updated-col");
        yield* fileSystem.makeDirectory(noUpdateDir);
        const noUpdateDbPath = path.join(noUpdateDir, "mutable.db");
        const noUpdateDb = yield* openDatabase(noUpdateDbPath);
        yield* noUpdateDb.exec("PRAGMA journal_mode = WAL");
        yield* noUpdateDb.exec("PRAGMA wal_autocheckpoint = 0");
        yield* noUpdateDb.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
        const blobV1 = paddedGeneration("same-len-1", 1780000000, 100, 0);
        const blobV2 = paddedGeneration("same-len-2", 1780000000, 120, 0);
        assert.strictEqual(blobV1.byteLength, blobV2.byteLength);
        yield* noUpdateDb.run("INSERT INTO gen_metadata VALUES (?, ?)", [0, blobV1]);

        let stats: AntigravityScanStats | undefined;
        const noUpdateCache = makeAntigravityUsageCache({
          onStats: (next) => {
            stats = next;
          },
        });
        const first = yield* readAntigravityUsage(noUpdateDir, 0, noUpdateCache);
        assert.deepStrictEqual(
          records(first).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [["antigravity:11:same-len-1", 100]],
        );

        yield* noUpdateDb.run("UPDATE gen_metadata SET data = ? WHERE idx = 0", [blobV2]);
        const second = yield* readAntigravityUsage(noUpdateDir, 0, noUpdateCache);
        assert.strictEqual(stats?.rowCacheHits, 0);
        assert.deepStrictEqual(
          records(second).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [["antigravity:11:same-len-2", 120]],
        );

        // 2. Table with time_updated reuses unchanged rowids across WAL appends and targeted updates,
        // and invalidates when the main DB file is replaced.
        const trackedDir = path.join(root, "tracked-col");
        yield* fileSystem.makeDirectory(trackedDir);
        const trackedDbPath = path.join(trackedDir, "tracked.db");
        const trackedDb = yield* openDatabase(trackedDbPath);
        yield* trackedDb.exec("PRAGMA journal_mode = WAL");
        yield* trackedDb.exec("PRAGMA wal_autocheckpoint = 0");
        yield* trackedDb.exec(
          "CREATE TABLE gen_metadata (idx INTEGER, data BLOB, time_updated INTEGER)",
        );
        yield* trackedDb.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
          0,
          paddedGeneration("t-0", 1780000000, 100, 0),
          1000,
        ]);
        yield* trackedDb.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
          1,
          paddedGeneration("t-1", 1780000010, 110, 0),
          1000,
        ]);

        let trackedStats: AntigravityScanStats | undefined;
        const trackedCache = makeAntigravityUsageCache({
          onStats: (next) => {
            trackedStats = next;
          },
        });
        const t1 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(records(t1).length, 2);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 2);

        // Append row 2 in WAL -> rows 0 & 1 come from rowid cache, only row 2 decodes.
        yield* trackedDb.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
          2,
          paddedGeneration("t-2", 1780000020, 120, 0),
          2000,
        ]);
        const t2 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(records(t2).length, 3);
        assert.strictEqual(trackedStats?.rowCacheHits, 2);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 1);

        // Same-length in-place UPDATE with bumped time_updated reuses rows 1 & 2, re-decodes row 0.
        const t0Updated = paddedGeneration("t-9", 1780000000, 125, 0);
        yield* trackedDb.run("UPDATE gen_metadata SET data = ?, time_updated = ? WHERE idx = 0", [
          t0Updated,
          3000,
        ]);
        const t3 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(trackedStats?.rowCacheHits, 2);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 1);
        assert.deepStrictEqual(
          records(t3).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [
            ["antigravity:11:t-9", 125],
            ["antigravity:11:t-1", 110],
            ["antigravity:11:t-2", 120],
          ],
        );

        // Same-length in-place WAL UPDATE with unchanged time_updated must not serve stale rowid data.
        const t0SameTs = paddedGeneration("t-8", 1780000000, 126, 0);
        assert.strictEqual(t0SameTs.byteLength, t0Updated.byteLength);
        yield* trackedDb.run("UPDATE gen_metadata SET data = ? WHERE idx = 0", [t0SameTs]);
        const t4 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(trackedStats?.rowCacheHits, 2);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 1);
        assert.deepStrictEqual(
          records(t4).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [
            ["antigravity:11:t-8", 126],
            ["antigravity:11:t-1", 110],
            ["antigravity:11:t-2", 120],
          ],
        );

        // Same-length in-place WAL UPDATE with NULL time_updated must not serve stale rowid data.
        const tNullV1 = paddedGeneration("t-n1", 1780000030, 140, 0);
        const tNullV2 = paddedGeneration("t-n2", 1780000030, 145, 0);
        assert.strictEqual(tNullV1.byteLength, tNullV2.byteLength);
        yield* trackedDb.run("INSERT INTO gen_metadata VALUES (?, ?, NULL)", [3, tNullV1]);
        const t5 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(trackedStats?.rowCacheHits, 3);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 1);
        assert.strictEqual(records(t5).length, 4);

        yield* trackedDb.run("UPDATE gen_metadata SET data = ? WHERE idx = 3", [tNullV2]);
        const t6 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(trackedStats?.rowCacheHits, 3);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 1);
        assert.deepStrictEqual(
          records(t6).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [
            ["antigravity:11:t-8", 126],
            ["antigravity:11:t-1", 110],
            ["antigravity:11:t-2", 120],
            ["antigravity:11:t-n2", 145],
          ],
        );

        // Touching WAL mtime without changing WAL bytes proves unchanged content and reuses all rows without paging.
        const touchedAtSec = 1_785_672_005;
        yield* Effect.promise(() =>
          NodeFSP.utimes(`${trackedDbPath}-wal`, touchedAtSec, touchedAtSec),
        );
        const t7 = yield* readAntigravityUsage(trackedDir, 0, trackedCache);
        assert.strictEqual(trackedStats?.decodes, 1);
        assert.strictEqual(trackedStats?.rowCacheHits, 4);
        assert.strictEqual(trackedStats?.generationRowsDecoded, 0);
        assert.strictEqual(trackedStats?.generationPages, 0);
        assert.deepStrictEqual(
          records(t7).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [
            ["antigravity:11:t-8", 126],
            ["antigravity:11:t-1", 110],
            ["antigravity:11:t-2", 120],
            ["antigravity:11:t-n2", 145],
          ],
        );

        // Replace DB file at same path (same rowids and time_updated) -> main DB identity changes, zero reuse.
        const replaceDir = path.join(root, "replace-tracked");
        yield* fileSystem.makeDirectory(replaceDir);
        const replaceTarget = path.join(replaceDir, "session.db");
        const replacementSource = path.join(root, "replacement-tracked.db");
        yield* seedDatabase(replaceTarget, (db) =>
          Effect.gen(function* () {
            yield* db.exec(
              "CREATE TABLE gen_metadata (idx INTEGER, data BLOB, time_updated INTEGER)",
            );
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
              0,
              paddedGeneration("orig-a", 1780000000, 100, 0),
              1000,
            ]);
          }),
        );
        let replaceStats: AntigravityScanStats | undefined;
        const replaceCache = makeAntigravityUsageCache({
          onStats: (next) => {
            replaceStats = next;
          },
        });
        yield* readAntigravityUsage(replaceDir, 0, replaceCache);
        yield* seedDatabase(replacementSource, (db) =>
          Effect.gen(function* () {
            yield* db.exec(
              "CREATE TABLE gen_metadata (idx INTEGER, data BLOB, time_updated INTEGER)",
            );
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?, ?)", [
              0,
              paddedGeneration("repl-b", 1780000000, 115, 0),
              1000,
            ]);
          }),
        );
        yield* fileSystem.rename(replacementSource, replaceTarget);
        const replaced = yield* readAntigravityUsage(replaceDir, 0, replaceCache);
        assert.strictEqual(replaceStats?.rowCacheHits, 0);
        assert.deepStrictEqual(
          records(replaced).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [["antigravity:11:repl-b", 115]],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists only dirty shards incrementally, heals a corrupt shard without re-decoding clean shards, and upgrades legacy v1 caches",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dir = path.join(root, "conversations");
        const cacheDir = path.join(root, "state");
        const persistPath = path.join(cacheDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const shardsDir = `${persistPath}.shards`;
        yield* fileSystem.makeDirectory(dir);

        for (let index = 0; index < 8; index++) {
          yield* seedDatabase(path.join(dir, `conv-${index}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`c-${index}`, 1780000000 + index * 10, 100 + index, 0),
              ]);
            }),
          );
        }

        let coldStats: AntigravityScanStats | undefined;
        const coldCache = makeAntigravityUsageCache({
          persistPath,
          onStats: (next) => {
            coldStats = next;
          },
        });
        const cold = yield* readAntigravityUsage(dir, 0, coldCache);
        assert.strictEqual(records(cold).length, 8);
        const initialShards = (yield* fileSystem.readDirectory(shardsDir)).toSorted();
        assert.isTrue(initialShards.length >= 2);
        assert.strictEqual(coldStats?.shardsWritten, initialShards.length);

        // Mutate a single DB -> only 1 dirty shard is rewritten.
        yield* seedDatabase(path.join(dir, "conv-0.db"), (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            paddedGeneration("c-0-extra", 1780000500, 50, 0),
          ]),
        );
        let incStats: AntigravityScanStats | undefined;
        const incCache = makeAntigravityUsageCache({
          persistPath,
          onStats: (next) => {
            incStats = next;
          },
        });
        const afterInc = yield* readAntigravityUsage(dir, 0, incCache);
        assert.strictEqual(records(afterInc).length, 9);
        assert.strictEqual(incStats?.decodes, 1);
        assert.strictEqual(incStats?.shardsWritten, 1);

        // Corrupt a single shard file -> fresh restart only re-decodes entries in that shard and heals it.
        const corruptShard = initialShards[0]!;
        yield* fileSystem.writeFileString(path.join(shardsDir, corruptShard), "{corrupt shard");
        const decodedOnCorrupt: string[] = [];
        const healed = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedOnCorrupt.push(file),
          }),
        );
        assert.isTrue(decodedOnCorrupt.length >= 1 && decodedOnCorrupt.length < 8);
        assert.deepStrictEqual(healed, afterInc);

        // Subsequent fresh restart hits all shards with zero decodes.
        const decodedAfterHeal: string[] = [];
        const warmAfterHeal = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedAfterHeal.push(file),
          }),
        );
        assert.deepStrictEqual(decodedAfterHeal, []);
        assert.deepStrictEqual(warmAfterHeal, afterInc);

        // Legacy v1 monolithic cache loads with zero decodes.
        const v1PersistPath = path.join(root, "legacy-state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        yield* fileSystem.makeDirectory(path.dirname(v1PersistPath), { recursive: true });
        const db0Path = yield* fileSystem.realPath(path.join(dir, "conv-0.db"));
        const db0Stat = yield* Effect.promise(() => NodeFSP.stat(db0Path, { bigint: true }));
        const v1Fingerprint = `${db0Stat.ino}:${db0Stat.size}:${db0Stat.mtimeNs}:${db0Stat.ctimeNs}/-`;
        yield* fileSystem.writeFileString(
          v1PersistPath,
          JSON.stringify({
            version: 1,
            entries: {
              [db0Path]: {
                fingerprint: v1Fingerprint,
                data: {
                  sessionId: "conv-0",
                  models: [],
                  candidates: [
                    [
                      1780000000000,
                      "gemini-3-pro",
                      100,
                      0,
                      0,
                      40,
                      0,
                      "antigravity:11:c-0",
                      0,
                      4,
                      2,
                      ["antigravity:11:c-0"],
                    ],
                  ],
                },
              },
            },
          }),
        );
        const decodedV1: string[] = [];
        const v1Result = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath: v1PersistPath,
            onDecode: (file) => decodedV1.push(file),
          }),
        );
        // conv-0.db came from the legacy v1 entry without decoding; the other 7 DBs decoded once.
        assert.strictEqual(decodedV1.length, 7);
        assert.isFalse(decodedV1.some((file) => file.endsWith("conv-0.db")));
        assert.deepStrictEqual(v1Result.errors, []);

        // Fresh restart against the migrated v2 cache hits all shards with zero decodes, including untouched conv-0.db.
        const decodedV1Restart: string[] = [];
        const v1Restart = yield* readAntigravityUsage(
          dir,
          0,
          makeAntigravityUsageCache({
            persistPath: v1PersistPath,
            onDecode: (file) => decodedV1Restart.push(file),
          }),
        );
        assert.deepStrictEqual(decodedV1Restart, []);
        assert.deepStrictEqual(v1Restart, v1Result);

        // Legacy v1 cache containing only untouched non-null entries (including another unwalked root)
        // must write all migrated shards before publishing v2 so restarts never lose them.
        const soloDir = path.join(root, "v1-solo-a");
        const unwalkedDir = path.join(root, "v1-solo-b");
        yield* fileSystem.makeDirectory(soloDir);
        yield* fileSystem.makeDirectory(unwalkedDir);
        const soloPath = path.join(soloDir, "solo-a.db");
        const unwalkedPath = path.join(unwalkedDir, "solo-b.db");
        yield* seedDatabase(soloPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              paddedGeneration("solo-a", 1780000100, 150, 0),
            ]);
          }),
        );
        yield* seedDatabase(unwalkedPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              paddedGeneration("solo-b", 1780000200, 250, 0),
            ]);
          }),
        );
        const soloReal = yield* fileSystem.realPath(soloPath);
        const unwalkedReal = yield* fileSystem.realPath(unwalkedPath);
        const soloStat = yield* Effect.promise(() => NodeFSP.stat(soloReal, { bigint: true }));
        const unwalkedStat = yield* Effect.promise(() =>
          NodeFSP.stat(unwalkedReal, { bigint: true }),
        );
        const v1UntouchedPersist = path.join(
          root,
          "legacy-untouched",
          ANTIGRAVITY_USAGE_DB_CACHE_FILE,
        );
        yield* fileSystem.makeDirectory(path.dirname(v1UntouchedPersist), { recursive: true });
        yield* fileSystem.writeFileString(
          v1UntouchedPersist,
          JSON.stringify({
            version: 1,
            entries: {
              [soloReal]: {
                fingerprint: `${soloStat.ino}:${soloStat.size}:${soloStat.mtimeNs}:${soloStat.ctimeNs}/-`,
                data: {
                  sessionId: "solo-a",
                  models: [],
                  candidates: [
                    [
                      1780000100000,
                      "gemini-3-pro",
                      150,
                      0,
                      0,
                      0,
                      0,
                      "antigravity:11:solo-a",
                      0,
                      4,
                      2,
                      ["antigravity:11:solo-a"],
                    ],
                  ],
                },
              },
              [unwalkedReal]: {
                fingerprint: `${unwalkedStat.ino}:${unwalkedStat.size}:${unwalkedStat.mtimeNs}:${unwalkedStat.ctimeNs}/-`,
                data: {
                  sessionId: "solo-b",
                  models: [],
                  candidates: [
                    [
                      1780000200000,
                      "gemini-3-pro",
                      250,
                      0,
                      0,
                      0,
                      0,
                      "antigravity:11:solo-b",
                      0,
                      4,
                      2,
                      ["antigravity:11:solo-b"],
                    ],
                  ],
                },
              },
            },
          }),
        );
        const decodedUntouchedV1: string[] = [];
        const untouchedFirst = yield* readAntigravityUsage(
          soloDir,
          0,
          makeAntigravityUsageCache({
            persistPath: v1UntouchedPersist,
            onDecode: (file) => decodedUntouchedV1.push(file),
          }),
        );
        assert.deepStrictEqual(decodedUntouchedV1, []);
        assert.strictEqual(records(untouchedFirst).length, 1);

        const migratedDoc = JSON.parse(yield* fileSystem.readFileString(v1UntouchedPersist)) as {
          readonly version: number;
          readonly entries: Record<string, { readonly shard: string }>;
        };
        assert.strictEqual(migratedDoc.version, 2);
        const migratedShards = new Set(
          Object.values(migratedDoc.entries).map((entry) => `shard-${entry.shard}.json`),
        );
        const writtenMigratedShards = new Set(
          yield* fileSystem.readDirectory(`${v1UntouchedPersist}.shards`),
        );
        for (const expectedShard of migratedShards) {
          assert.isTrue(writtenMigratedShards.has(expectedShard));
        }

        const decodedAfterUntouchedMigration: string[] = [];
        const migratedBoth = yield* readAntigravityUsage(
          [soloDir, unwalkedDir],
          0,
          makeAntigravityUsageCache({
            persistPath: v1UntouchedPersist,
            onDecode: (file) => decodedAfterUntouchedMigration.push(file),
          }),
        );
        assert.deepStrictEqual(decodedAfterUntouchedMigration, []);
        assert.deepStrictEqual(
          records(migratedBoth).map((r) => [r.dedupeKey, r.totals.uncachedInputTokens]),
          [
            ["antigravity:11:solo-a", 150],
            ["antigravity:11:solo-b", 250],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prunes deleted databases from both memory and manifest maps without short-circuiting",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const pruneDir = path.join(root, "prune-delete");
        const prunePersist = path.join(root, "prune-state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        yield* fileSystem.makeDirectory(pruneDir);
        const keepPath = path.join(pruneDir, "keep.db");
        const dropPath = path.join(pruneDir, "drop.db");
        yield* seedDatabase(keepPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              paddedGeneration("keep-1", 1780000300, 111, 0),
            ]);
          }),
        );
        yield* seedDatabase(dropPath, (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              paddedGeneration("drop-1", 1780000400, 222, 0),
            ]);
          }),
        );
        const keepReal = yield* fileSystem.realPath(keepPath);
        const dropReal = yield* fileSystem.realPath(dropPath);
        const pruneCache = makeAntigravityUsageCache({ persistPath: prunePersist });
        yield* readAntigravityUsage(pruneDir, 0, pruneCache);
        assert.isTrue(pruneCache.entries.has(dropReal));
        assert.isTrue(pruneCache.manifestEntries.has(dropReal));

        yield* fileSystem.remove(dropPath);
        const afterDrop = yield* readAntigravityUsage(pruneDir, 0, pruneCache);
        assert.deepStrictEqual(
          records(afterDrop).map((r) => r.dedupeKey),
          ["antigravity:11:keep-1"],
        );
        assert.isFalse(pruneCache.entries.has(dropReal));
        assert.isFalse(pruneCache.manifestEntries.has(dropReal));
        const persistedAfterDrop = JSON.parse(yield* fileSystem.readFileString(prunePersist)) as {
          readonly entries: Record<string, unknown>;
        };
        assert.isTrue(keepReal in persistedAfterDrop.entries);
        assert.isFalse(dropReal in persistedAfterDrop.entries);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "matches exact totals across four frozen preset windows (cold, warm, restart) and handles narrow-first overlapping scans",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const homeDir = path.join(root, "home");
        const dataDir = path.join(root, "ag-data");
        const convDir = path.join(dataDir, "conversations");
        yield* liveFs.makeDirectory(homeDir, { recursive: true });
        yield* liveFs.makeDirectory(convDir, { recursive: true });

        const nowMs = Date.parse("2026-08-02T12:00:00Z");
        const dayMs = 86_400_000;
        const windows = [
          nowMs - 1 * dayMs,
          nowMs - 7 * dayMs,
          nowMs - 30 * dayMs,
          nowMs - 90 * dayMs,
        ] as const;

        // Seed 5 DBs spanning >90d, 60d, 15d, 3d, 6h; oldest teaches model 9101 used by newest.
        const ages = [100, 60, 15, 3, 0.25] as const;
        for (const [index, ageDays] of ages.entries()) {
          const tsSec = Math.floor((nowMs - ageDays * dayMs) / 1000);
          yield* seedDatabase(path.join(convDir, `w-${index}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              if (index === 0) {
                yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                  0,
                  new Uint8Array(
                    protoBytes(1, [
                      ...protoNumber(3, 9101),
                      ...protoText(19, "Gemini 9.5 Pro"),
                      ...protoBytes(4, [
                        ...protoNumber(1, 9101),
                        ...protoNumber(2, 100),
                        ...protoText(11, `w-${index}`),
                      ]),
                      ...protoBytes(9, protoBytes(4, protoNumber(1, tsSec))),
                    ]),
                  ),
                ]);
              } else {
                yield* db.run("INSERT INTO steps VALUES (?, ?)", [
                  0,
                  new Uint8Array([
                    ...protoBytes(9, [
                      ...protoNumber(1, index === 4 ? 9101 : 246),
                      ...protoNumber(2, 100 * (index + 1)),
                      ...protoNumber(3, 25 * (index + 1)),
                      ...protoText(11, `w-${index}`),
                    ]),
                    ...protoBytes(8, protoNumber(1, tsSec)),
                  ]),
                ]);
              }
            }),
          );
        }

        const rates = parseRateTable({
          "gemini-2.5-pro": { input_cost_per_token: 1.25e-6, output_cost_per_token: 10e-6 },
          "gemini-9.5-pro": { input_cost_per_token: 4e-6, output_cost_per_token: 20e-6 },
        });
        const totalCostAndTokens = (
          scans: Effect.Success<ReturnType<AntigravityUsage.AntigravityUsage["Service"]["scan"]>>,
        ) => {
          let input = 0;
          let output = 0;
          let cost = 0;
          for (const entry of scans) {
            for (const file of entry.files ?? []) {
              for (const record of file.records) {
                input += record.totals.uncachedInputTokens;
                output += record.totals.outputTokens;
                cost += priceUsage(rates, record).costUsd;
              }
            }
          }
          return { input, output, cost: Number(cost.toFixed(9)) };
        };

        const instances = [
          {
            instanceId: ProviderInstanceId.make("acct-preset"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: dataDir },
            configured: false,
          },
        ] as const;

        const makeEnv = (fs: FileSystem.FileSystem, envStateDir: string) =>
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, fs),
            Layer.succeed(Path.Path, path),
            Digest.layerWebCrypto,
            Layer.succeed(HostProcess.HomeDirectory, homeDir),
            Layer.mock(ProviderHost.ProviderHost)({
              paths: {
                cwd: root,
                baseDir: root,
                stateDir: envStateDir,
                providerStatusCacheDir: path.join(envStateDir, "status"),
                attachmentsDir: path.join(envStateDir, "attachments"),
              },
              settings: {
                get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
                withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
                changes: Stream.empty,
                subscribe: Effect.succeed(Stream.empty),
              },
              resolveAttachmentPath: () => null,
            }),
          );

        // Independent expected totals from the seeded fixture (newest 24h record learns gemini-9.5-pro from >90d w-0.db).
        const expectedWindows = [
          {
            label: "24h",
            windowStartMs: windows[0],
            expected: { input: 500, output: 125, cost: 0.0045 },
          },
          {
            label: "7d",
            windowStartMs: windows[1],
            expected: { input: 900, output: 225, cost: 0.006 },
          },
          {
            label: "30d",
            windowStartMs: windows[2],
            expected: { input: 1200, output: 300, cost: 0.007125 },
          },
          {
            label: "90d",
            windowStartMs: windows[3],
            expected: { input: 1400, output: 350, cost: 0.007875 },
          },
        ] as const;

        // Fresh isolated cold cache per preset window, followed by warm scan and fresh restart scan.
        for (const { label, windowStartMs, expected } of expectedWindows) {
          const windowStateDir = path.join(root, `state-${label}`);
          yield* liveFs.makeDirectory(windowStateDir, { recursive: true });
          const coldDecoded: string[] = [];
          yield* Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                AntigravityUsage.makeLayer({
                  onDecode: (file) => coldDecoded.push(file),
                }).pipe(Layer.provide(makeEnv(liveFs, windowStateDir))),
              );
              const usage = Context.get(ctx, AntigravityUsage.AntigravityUsage);
              const cold = yield* usage.scan({ instances, windowStartMs });
              assert.strictEqual(coldDecoded.length, 5);
              assert.deepStrictEqual(totalCostAndTokens(cold), expected);

              const warmDecodedBefore = coldDecoded.length;
              const warm = yield* usage.scan({ instances, windowStartMs });
              assert.strictEqual(coldDecoded.length, warmDecodedBefore);
              assert.deepStrictEqual(totalCostAndTokens(warm), expected);
            }),
          );

          const restartDecoded: string[] = [];
          const restarted = yield* Effect.scoped(
            Effect.gen(function* () {
              const ctx = yield* Layer.build(
                AntigravityUsage.makeLayer({
                  onDecode: (file) => restartDecoded.push(file),
                }).pipe(Layer.provide(makeEnv(liveFs, windowStateDir))),
              );
              const usage = Context.get(ctx, AntigravityUsage.AntigravityUsage);
              return yield* usage.scan({ instances, windowStartMs });
            }),
          );
          assert.deepStrictEqual(restartDecoded, []);
          assert.deepStrictEqual(totalCostAndTokens(restarted), expected);
        }

        // Narrow-first overlapping scan followed by wide scan returns exact results for both without double-decoding.
        const narrowEntered = yield* Deferred.make<void>();
        const releaseNarrow = yield* Deferred.make<void>();
        let gated = false;
        const canonicalConv = yield* liveFs.realPath(convDir);
        const gatingFs = FileSystem.FileSystem.of({
          ...liveFs,
          readDirectory: (target) =>
            Effect.gen(function* () {
              if (!gated && (target === canonicalConv || target === convDir)) {
                gated = true;
                yield* Deferred.succeed(narrowEntered, undefined);
                yield* Deferred.await(releaseNarrow);
              }
              return yield* liveFs.readDirectory(target);
            }),
        });
        const freshState = path.join(root, "overlap-state");
        yield* liveFs.makeDirectory(freshState, { recursive: true });
        const decodedOverlap: string[] = [];
        const [narrowRes, wideRes] = yield* Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(
              AntigravityUsage.makeLayer({
                onDecode: (file) => decodedOverlap.push(file),
              }).pipe(Layer.provide(makeEnv(gatingFs, freshState))),
            );
            const usage = Context.get(ctx, AntigravityUsage.AntigravityUsage);
            const fNarrow = yield* Effect.forkChild(
              usage.scan({ instances, windowStartMs: windows[0] }),
            );
            yield* Deferred.await(narrowEntered);
            const fWide = yield* Effect.forkChild(
              usage.scan({ instances, windowStartMs: windows[3] }),
            );
            yield* Deferred.succeed(releaseNarrow, undefined);
            return [yield* Fiber.join(fNarrow), yield* Fiber.join(fWide)] as const;
          }),
        );
        assert.strictEqual(decodedOverlap.length, 5);
        assert.deepStrictEqual(totalCostAndTokens(narrowRes), expectedWindows[0].expected);
        assert.deepStrictEqual(totalCostAndTokens(wideRes), expectedWindows[3].expected);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "skips futile cold shard hydration, persists shards atomically with manifest last, preserves untouched shard siblings, and reads large WAL and gapped rowids",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;
        const dirA = path.join(root, "acct-a");
        const dirB = path.join(root, "acct-b");
        const cacheDir = path.join(root, "state");
        const persistPath = path.join(cacheDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const shardsDir = `${persistPath}.shards`;
        yield* liveFs.makeDirectory(dirA, { recursive: true });
        yield* liveFs.makeDirectory(dirB, { recursive: true });

        // Seed 12 DBs across two accounts so some accounts share shard buckets.
        for (let i = 0; i < 6; i++) {
          yield* seedDatabase(path.join(dirA, `a-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`acct-a-${i}`, 1780000000 + i, 100 + i, 0),
              ]);
            }),
          );
          yield* seedDatabase(path.join(dirB, `b-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`acct-b-${i}`, 1780001000 + i, 200 + i, 0),
              ]);
            }),
          );
        }

        const coldShardReads: string[] = [];
        const coldMkdirs: string[] = [];
        const coldRenames: string[] = [];
        let makeTempFileCalls = 0;
        const coldFs = FileSystem.FileSystem.of({
          ...liveFs,
          readFileString: (target, encoding) => {
            if (target.startsWith(shardsDir)) coldShardReads.push(target);
            return liveFs.readFileString(target, encoding);
          },
          makeDirectory: (target, options) => {
            if (target === cacheDir || target === shardsDir) coldMkdirs.push(target);
            return liveFs.makeDirectory(target, options);
          },
          makeTempFile: (options) => {
            makeTempFileCalls += 1;
            return liveFs.makeTempFile(options);
          },
          makeTempFileScoped: (options) => {
            makeTempFileCalls += 1;
            return liveFs.makeTempFileScoped(options);
          },
          rename: (oldPath, newPath) => {
            coldRenames.push(newPath);
            return liveFs.rename(oldPath, newPath);
          },
        });

        const coldCache = makeAntigravityUsageCache({ persistPath });
        const cold = yield* readAntigravityUsage([dirA, dirB], 0, coldCache).pipe(
          Effect.provideService(FileSystem.FileSystem, coldFs),
        );
        assert.strictEqual(records(cold).length, 12);
        assert.deepStrictEqual(coldShardReads, []);
        assert.strictEqual(coldMkdirs.length, 1);
        assert.strictEqual(makeTempFileCalls, 0);
        assert.isTrue(coldRenames.length >= 2);
        assert.strictEqual(coldRenames[coldRenames.length - 1], persistPath);
        assert.isFalse(
          (yield* liveFs.readDirectory(cacheDir)).some((entry) => entry.endsWith(".tmp")),
        );
        assert.isFalse(
          (yield* liveFs.readDirectory(shardsDir)).some((entry) => entry.endsWith(".tmp")),
        );

        // Fresh restart after cold persist hits zero decodes.
        const decodedRestart: string[] = [];
        const restarted = yield* readAntigravityUsage(
          [dirA, dirB],
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedRestart.push(file),
          }),
        );
        assert.deepStrictEqual(decodedRestart, []);
        assert.deepStrictEqual(restarted, cold);

        // Mutate one DB in dirA and scan ONLY dirA from a fresh cache -> untouched dirB entries
        // sharing the dirty shard must be hydrated from disk and preserved.
        yield* seedDatabase(path.join(dirA, "a-0.db"), (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            paddedGeneration("acct-a-0-extra", 1780002000, 77, 0),
          ]),
        );
        const partialResult = yield* readAntigravityUsage(
          dirA,
          0,
          makeAntigravityUsageCache({ persistPath }),
        );
        assert.strictEqual(records(partialResult).length, 7);

        const decodedAfterPartial: string[] = [];
        const bothAfterPartial = yield* readAntigravityUsage(
          [dirA, dirB],
          0,
          makeAntigravityUsageCache({
            persistPath,
            onDecode: (file) => decodedAfterPartial.push(file),
          }),
        );
        assert.deepStrictEqual(decodedAfterPartial, []);
        assert.strictEqual(records(bothAfterPartial).length, 13);

        // Simulated shard rename failure cleans up its temp file, skips manifest publish, and recovers on retry.
        const failCacheDir = path.join(root, "fail-state");
        const failPersist = path.join(failCacheDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const failShardsDir = `${failPersist}.shards`;
        let shouldFailRename = true;
        const failingFs = FileSystem.FileSystem.of({
          ...liveFs,
          rename: (oldPath, newPath) => {
            if (shouldFailRename && newPath.startsWith(failShardsDir)) {
              shouldFailRename = false;
              return liveFs.rename(path.join(root, "nonexistent-rename-source"), newPath);
            }
            return liveFs.rename(oldPath, newPath);
          },
        });
        const retryCache = makeAntigravityUsageCache({ persistPath: failPersist });
        yield* readAntigravityUsage(dirA, 0, retryCache).pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
        );
        assert.isFalse(yield* liveFs.exists(failPersist));
        assert.isTrue(retryCache.dirty);
        assert.isFalse(
          (yield* liveFs.readDirectory(failShardsDir)).some((entry) => entry.endsWith(".tmp")),
        );
        yield* readAntigravityUsage(dirA, 0, retryCache);
        assert.isTrue(yield* liveFs.exists(failPersist));
        assert.isFalse(retryCache.dirty);

        // Heavy WAL DB (>= 4 MiB triggers readerWorker) and gapped rowids (exercises rowid IN fallback).
        const heavyDir = path.join(root, "heavy-and-gapped");
        yield* liveFs.makeDirectory(heavyDir, { recursive: true });
        yield* seedDatabase(path.join(heavyDir, "heavy-wal.db"), (db) =>
          Effect.gen(function* () {
            yield* db.exec("PRAGMA journal_mode = WAL");
            yield* db.exec("PRAGMA wal_autocheckpoint = 0");
            yield* createTables(db);
            yield* db.exec("BEGIN");
            for (let idx = 0; idx < 3; idx++) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                paddedGeneration(`heavy-${idx}`, 1780003000 + idx, 300 + idx, 1_572_864),
              ]);
            }
            yield* db.exec("COMMIT");
          }),
        );
        yield* seedDatabase(path.join(heavyDir, "gapped-rowids.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            for (let idx = 0; idx < 5; idx++) {
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                idx,
                paddedGeneration(`gap-${idx}`, 1780004000 + idx, 400 + idx, 0),
              ]);
            }
            yield* db.exec("DELETE FROM gen_metadata WHERE idx IN (1, 3)");
          }),
        );
        const heavyRes = yield* readAntigravityUsage(heavyDir, 0);
        assert.deepStrictEqual(heavyRes.errors, []);
        assert.deepStrictEqual(
          records(heavyRes).map((record) => [record.dedupeKey, record.totals.uncachedInputTokens]),
          [
            ["antigravity:11:gap-0", 400],
            ["antigravity:11:gap-2", 402],
            ["antigravity:11:gap-4", 404],
            ["antigravity:11:heavy-0", 300],
            ["antigravity:11:heavy-1", 301],
            ["antigravity:11:heavy-2", 302],
          ],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps small WAL and non-WAL paged reads inside a consistent read transaction", () =>
    Effect.gen(function* () {
      const liveFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* tempDir;

      // 1. Small WAL DB (< 4 MiB, 20 rows -> 2 pages): concurrent writer commits between page 0 and page 1.
      const walDir = path.join(root, "small-wal");
      yield* liveFs.makeDirectory(walDir, { recursive: true });
      const walDbPath = path.join(walDir, "small-wal.db");
      yield* seedDatabase(walDbPath, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode = WAL");
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 0; idx < 20; idx++) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              paddedGeneration(`wal-${idx}`, 1780010000 + idx, 100, 0),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );

      const walPage0Done = yield* Deferred.make<void>();
      const walWriterDone = yield* Deferred.make<void>();
      let walGated = false;
      const walCache = makeAntigravityUsageCache({
        onPage: (table, pageIndex) =>
          table === "gen_metadata" && pageIndex === 0 && !walGated
            ? Effect.gen(function* () {
                walGated = true;
                yield* Deferred.succeed(walPage0Done, undefined);
                yield* Deferred.await(walWriterDone);
              })
            : Effect.void,
      });

      const walReaderFiber = yield* Effect.forkChild(readAntigravityUsage(walDir, 0, walCache));
      yield* Deferred.await(walPage0Done);
      yield* seedDatabase(walDbPath, (db) =>
        Effect.gen(function* () {
          yield* db.exec("BEGIN IMMEDIATE");
          for (let idx = 0; idx < 20; idx++) {
            yield* db.run("UPDATE gen_metadata SET data = ? WHERE idx = ?", [
              paddedGeneration(`wal-${idx}`, 1780010000 + idx, 500, 0),
              idx,
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );
      yield* Deferred.succeed(walWriterDone, undefined);
      const walFirst = yield* Fiber.join(walReaderFiber);
      assert.deepStrictEqual(walFirst.errors, []);
      assert.strictEqual(records(walFirst).length, 20);
      assert.isTrue(
        records(walFirst).every((record) => record.totals.uncachedInputTokens === 100),
        `Expected consistent snapshot (all 100), got ${JSON.stringify(records(walFirst).map((r) => r.totals.uncachedInputTokens))}`,
      );
      const walSecond = yield* readAntigravityUsage(walDir, 0, walCache);
      assert.strictEqual(records(walSecond).length, 20);
      assert.isTrue(
        records(walSecond).every((record) => record.totals.uncachedInputTokens === 500),
      );

      // 2. Small non-WAL DB (< 4 MiB, 20 rows -> 2 pages): active read transaction holds SHARED lock across pages.
      const nonWalDir = path.join(root, "small-non-wal");
      yield* liveFs.makeDirectory(nonWalDir, { recursive: true });
      const nonWalDbPath = path.join(nonWalDir, "small-delete.db");
      yield* seedDatabase(nonWalDbPath, (db) =>
        Effect.gen(function* () {
          yield* db.exec("PRAGMA journal_mode = DELETE");
          yield* createTables(db);
          yield* db.exec("BEGIN");
          for (let idx = 0; idx < 20; idx++) {
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              idx,
              paddedGeneration(`del-${idx}`, 1780020000 + idx, 100, 0),
            ]);
          }
          yield* db.exec("COMMIT");
        }),
      );

      const nonWalPage0Done = yield* Deferred.make<void>();
      const nonWalWriterDone = yield* Deferred.make<void>();
      let nonWalGated = false;
      const nonWalCache = makeAntigravityUsageCache({
        onPage: (table, pageIndex) =>
          table === "gen_metadata" && pageIndex === 0 && !nonWalGated
            ? Effect.gen(function* () {
                nonWalGated = true;
                yield* Deferred.succeed(nonWalPage0Done, undefined);
                yield* Deferred.await(nonWalWriterDone);
              })
            : Effect.void,
      });

      const nonWalReaderFiber = yield* Effect.forkChild(
        readAntigravityUsage(nonWalDir, 0, nonWalCache),
      );
      yield* Deferred.await(nonWalPage0Done);
      const concurrentWriteExit = yield* Effect.exit(
        seedDatabase(nonWalDbPath, (db) =>
          Effect.gen(function* () {
            yield* db.exec("PRAGMA busy_timeout = 0");
            yield* db.run("UPDATE gen_metadata SET data = ? WHERE idx = ?", [
              paddedGeneration("del-19", 1780020019, 500, 0),
              19,
            ]);
          }),
        ),
      );
      yield* Deferred.succeed(nonWalWriterDone, undefined);
      const nonWalFirst = yield* Fiber.join(nonWalReaderFiber);
      assert.isTrue(
        Exit.isFailure(concurrentWriteExit),
        "Expected concurrent non-WAL write with busy_timeout=0 to fail while read transaction holds SHARED lock",
      );
      assert.deepStrictEqual(nonWalFirst.errors, []);
      assert.strictEqual(records(nonWalFirst).length, 20);
      assert.isTrue(
        records(nonWalFirst).every((record) => record.totals.uncachedInputTokens === 100),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retains dirty shards and propagates interrupts during v1 migration and shard hydration",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;

        // 1. Interrupted v1 migration during shard write retains dirty shards and propagates interrupt.
        const v1Dir = path.join(root, "v1-interrupt-dbs");
        yield* liveFs.makeDirectory(v1Dir, { recursive: true });
        const v1Entries: Record<string, unknown> = {};
        for (let i = 0; i < 4; i++) {
          const dbPath = path.join(v1Dir, `mig-${i}.db`);
          yield* seedDatabase(dbPath, (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`mig-${i}`, 1780030000 + i, 120 + i, 0),
              ]);
            }),
          );
          const canonical = yield* liveFs.realPath(dbPath);
          const stat = yield* Effect.promise(() => NodeFSP.stat(canonical, { bigint: true }));
          v1Entries[canonical] = {
            fingerprint: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}/-`,
            data: {
              sessionId: `mig-${i}`,
              models: [],
              candidates: [
                [
                  (1780030000 + i) * 1000,
                  "gemini-3-pro",
                  120 + i,
                  0,
                  0,
                  40,
                  0,
                  `antigravity:11:mig-${i}`,
                  0,
                  4,
                  2,
                  [`antigravity:11:mig-${i}`],
                ],
              ],
            },
          };
        }
        const v1CacheDir = path.join(root, "v1-interrupt-state");
        const v1PersistPath = path.join(v1CacheDir, ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const v1ShardsDir = `${v1PersistPath}.shards`;
        yield* liveFs.makeDirectory(v1CacheDir, { recursive: true });
        yield* liveFs.writeFileString(
          v1PersistPath,
          JSON.stringify({ version: 1, entries: v1Entries }),
        );

        const v1WriteEntered = yield* Deferred.make<void>();
        const v1WriteHold = yield* Deferred.make<void>();
        let v1FirstWriteClaimed = false;
        const v1InterruptFs = FileSystem.FileSystem.of({
          ...liveFs,
          writeFileString: (target, data, options) =>
            Effect.gen(function* () {
              if (target.startsWith(v1ShardsDir)) {
                if (v1FirstWriteClaimed) {
                  yield* Deferred.await(v1WriteHold);
                } else {
                  v1FirstWriteClaimed = true;
                }
              }
              return yield* liveFs.writeFileString(target, data, options);
            }),
          rename: (oldPath, newPath) =>
            Effect.gen(function* () {
              if (newPath.startsWith(v1ShardsDir)) {
                yield* Deferred.succeed(v1WriteEntered, undefined);
                yield* Deferred.await(v1WriteHold);
              }
              return yield* liveFs.rename(oldPath, newPath);
            }),
        });
        const v1Cache = makeAntigravityUsageCache({ persistPath: v1PersistPath });
        const v1Fiber = yield* Effect.forkChild(
          readAntigravityUsage(v1Dir, 0, v1Cache).pipe(
            Effect.provideService(FileSystem.FileSystem, v1InterruptFs),
          ),
        );
        yield* Deferred.await(v1WriteEntered);
        yield* Fiber.interrupt(v1Fiber);
        const v1Exit = yield* Fiber.await(v1Fiber);
        assert.isTrue(Exit.isFailure(v1Exit) && Cause.hasInterruptsOnly(v1Exit.cause));
        assert.isTrue(v1Cache.dirty);
        assert.isTrue(v1Cache.dirtyShards.size > 0);
        const manifestWhileInterrupted = JSON.parse(
          yield* liveFs.readFileString(v1PersistPath),
        ) as {
          readonly version: number;
        };
        assert.strictEqual(manifestWhileInterrupted.version, 1);
        if (yield* liveFs.exists(v1ShardsDir)) {
          assert.isFalse(
            (yield* liveFs.readDirectory(v1ShardsDir)).some((entry) => entry.endsWith(".tmp")),
          );
        }

        // Retrying on the same cache completes the v1 -> v2 migration cleanly.
        const v1Retried = yield* readAntigravityUsage(v1Dir, 0, v1Cache);
        assert.strictEqual(records(v1Retried).length, 4);
        assert.isFalse(v1Cache.dirty);
        assert.strictEqual(v1Cache.dirtyShards.size, 0);
        const migratedManifest = JSON.parse(yield* liveFs.readFileString(v1PersistPath)) as {
          readonly version: number;
        };
        assert.strictEqual(migratedManifest.version, 2);
        const v1RestartDecoded: string[] = [];
        const v1Restarted = yield* readAntigravityUsage(
          v1Dir,
          0,
          makeAntigravityUsageCache({
            persistPath: v1PersistPath,
            onDecode: (file) => v1RestartDecoded.push(file),
          }),
        );
        assert.deepStrictEqual(v1RestartDecoded, []);
        assert.deepStrictEqual(v1Restarted, v1Retried);

        // 2. Interrupted dirty persist during shard hydration retains dirty shard, keeps shard unloaded, and propagates interrupt.
        const dirA = path.join(root, "hyd-a");
        const dirB = path.join(root, "hyd-b");
        const hydPersistPath = path.join(root, "hyd-state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const hydShardsDir = `${hydPersistPath}.shards`;
        yield* liveFs.makeDirectory(dirA, { recursive: true });
        yield* liveFs.makeDirectory(dirB, { recursive: true });
        for (let i = 0; i < 8; i++) {
          const dirASub = path.join(dirA, `sub-${i}`);
          yield* liveFs.makeDirectory(dirASub, { recursive: true });
          yield* seedDatabase(path.join(dirASub, `ha-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`ha-${i}`, 1780040000 + i, 100 + i, 0),
              ]);
            }),
          );
          yield* seedDatabase(path.join(dirB, `hb-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`hb-${i}`, 1780041000 + i, 200 + i, 0),
              ]);
            }),
          );
        }
        yield* readAntigravityUsage(
          [dirA, dirB],
          0,
          makeAntigravityUsageCache({ persistPath: hydPersistPath }),
        );
        const initialHydManifest = JSON.parse(yield* liveFs.readFileString(hydPersistPath)) as {
          readonly entries: Record<string, { readonly shard: string }>;
        };
        const dirACanon = yield* liveFs.realPath(dirA);
        const dirBCanon = yield* liveFs.realPath(dirB);
        const dirBShards = new Set(
          Object.entries(initialHydManifest.entries)
            .filter(([key]) => key.startsWith(dirBCanon))
            .map(([, entry]) => entry.shard),
        );
        const sharedEntry = Object.entries(initialHydManifest.entries).find(
          ([key, entry]) => key.startsWith(dirACanon) && dirBShards.has(entry.shard),
        );
        assert.isDefined(sharedEntry);
        const [sharedDbPath, { shard: sharedShard }] = sharedEntry!;
        const sharedDbDir = path.dirname(sharedDbPath);
        yield* seedDatabase(sharedDbPath, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            paddedGeneration("ha-mutated", 1780049000, 333, 0),
          ]),
        );

        const expectedShardFile = path.join(hydShardsDir, `shard-${sharedShard}.json`);
        const hydEntered = yield* Deferred.make<void>();
        const hydHold = yield* Deferred.make<void>();
        const hydCache = makeAntigravityUsageCache({ persistPath: hydPersistPath });
        const hydInterruptFs = FileSystem.FileSystem.of({
          ...liveFs,
          readFileString: (target, encoding) =>
            Effect.gen(function* () {
              if (target === expectedShardFile) {
                assert.isTrue(hydCache.dirty);
                assert.isTrue(hydCache.dirtyShards.has(sharedShard));
                yield* Deferred.succeed(hydEntered, undefined);
                yield* Deferred.await(hydHold);
              }
              return yield* liveFs.readFileString(target, encoding);
            }),
        });
        const hydFiber = yield* Effect.forkChild(
          readAntigravityUsage(sharedDbDir, 0, hydCache).pipe(
            Effect.provideService(FileSystem.FileSystem, hydInterruptFs),
          ),
        );
        yield* Deferred.await(hydEntered);
        yield* Fiber.interrupt(hydFiber);
        const hydExit = yield* Fiber.await(hydFiber);
        assert.isTrue(Exit.isFailure(hydExit) && Cause.hasInterruptsOnly(hydExit.cause));
        assert.isTrue(hydCache.dirty);
        assert.isTrue(hydCache.dirtyShards.has(sharedShard));
        assert.isFalse(hydCache.loadedShards.has(sharedShard));

        // Retrying persists the updated dirA entry AND preserves untouched dirB siblings in the shared shard.
        const hydRetried = yield* readAntigravityUsage(sharedDbDir, 0, hydCache);
        assert.strictEqual(records(hydRetried).length, 2);
        assert.isFalse(hydCache.dirty);
        const hydRestartDecoded: string[] = [];
        const hydRestarted = yield* readAntigravityUsage(
          [dirA, dirB],
          0,
          makeAntigravityUsageCache({
            persistPath: hydPersistPath,
            onDecode: (file) => hydRestartDecoded.push(file),
          }),
        );
        assert.deepStrictEqual(hydRestartDecoded, []);
        assert.strictEqual(records(hydRestarted).length, 17);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "snapshots manifest and shard generation coherently across overlapping scans during writes and hydration",
    () =>
      Effect.gen(function* () {
        const liveFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* tempDir;

        const assertPersistedCoherence = Effect.fn("assertPersistedCoherence")(function* (
          persistPath: string,
        ) {
          const manifest = JSON.parse(yield* liveFs.readFileString(persistPath)) as {
            readonly version: number;
            readonly entries: Record<
              string,
              { readonly fingerprint: string; readonly shard: string; readonly isNull: boolean }
            >;
          };
          assert.strictEqual(manifest.version, 2);
          const shardCache = new Map<string, Record<string, { readonly fingerprint: string }>>();
          for (const [canonical, entry] of Object.entries(manifest.entries)) {
            if (entry.isNull) continue;
            let shardEntries = shardCache.get(entry.shard);
            if (shardEntries === undefined) {
              const shardFile = path.join(`${persistPath}.shards`, `shard-${entry.shard}.json`);
              assert.isTrue(
                yield* liveFs.exists(shardFile),
                `Manifest references missing shard ${entry.shard} for ${canonical}`,
              );
              const parsed = JSON.parse(yield* liveFs.readFileString(shardFile)) as {
                readonly entries: Record<string, { readonly fingerprint: string }>;
              };
              shardEntries = parsed.entries;
              shardCache.set(entry.shard, shardEntries);
            }
            const shardEntry = shardEntries[canonical];
            assert.isDefined(
              shardEntry,
              `Manifest references ${canonical} missing from shard ${entry.shard}`,
            );
            assert.strictEqual(
              shardEntry!.fingerprint,
              entry.fingerprint,
              `Manifest/shard fingerprint mismatch for ${canonical}`,
            );
          }
          return manifest;
        });

        // 1. Overlapping scan mutates cache DURING shard write: manifest published by Scan A must
        //    match only Scan A's written shard generation, while Scan B's dirty work stays queued.
        const writeDirA = path.join(root, "overlap-write-a");
        const writeDirB = path.join(root, "overlap-write-b");
        const writeDirBSentinel = path.join(writeDirB, "z-sentinel");
        const writePersistPath = path.join(
          root,
          "overlap-write-state",
          ANTIGRAVITY_USAGE_DB_CACHE_FILE,
        );
        const writeShardsDir = `${writePersistPath}.shards`;
        yield* liveFs.makeDirectory(writeDirA, { recursive: true });
        yield* liveFs.makeDirectory(writeDirBSentinel, { recursive: true });
        yield* seedDatabase(path.join(writeDirA, "a-0.db"), (db) =>
          Effect.gen(function* () {
            yield* createTables(db);
            yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
              0,
              paddedGeneration("ow-a-0", 1780050000, 111, 0),
            ]);
          }),
        );
        for (let i = 0; i < 4; i++) {
          yield* seedDatabase(path.join(writeDirB, `b-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`ow-b-${i}`, 1780051000 + i, 222 + i, 0),
              ]);
            }),
          );
        }

        const scanAWritingShard = yield* Deferred.make<void>();
        const releaseScanAWrite = yield* Deferred.make<void>();
        const scanBMutatedCache = yield* Deferred.make<void>();
        const releaseScanB = yield* Deferred.make<void>();
        let gatedScanAWrite = false;
        const scanAFs = FileSystem.FileSystem.of({
          ...liveFs,
          writeFileString: (target, data, options) =>
            Effect.gen(function* () {
              if (!gatedScanAWrite && target.startsWith(writeShardsDir)) {
                gatedScanAWrite = true;
                yield* Deferred.succeed(scanAWritingShard, undefined);
                yield* Deferred.await(releaseScanAWrite);
              }
              return yield* liveFs.writeFileString(target, data, options);
            }),
        });
        const canonSentinel = yield* liveFs.realPath(writeDirBSentinel);
        const scanBFs = FileSystem.FileSystem.of({
          ...liveFs,
          readDirectory: (target) =>
            Effect.gen(function* () {
              if (target === writeDirBSentinel || target === canonSentinel) {
                yield* Deferred.succeed(scanBMutatedCache, undefined);
                yield* Deferred.await(releaseScanB);
              }
              return yield* liveFs.readDirectory(target);
            }),
        });

        const sharedWriteCache = makeAntigravityUsageCache({ persistPath: writePersistPath });
        const scanAFiber = yield* Effect.forkChild(
          readAntigravityUsage(writeDirA, 0, sharedWriteCache).pipe(
            Effect.provideService(FileSystem.FileSystem, scanAFs),
          ),
        );
        yield* Deferred.await(scanAWritingShard);
        const scanBFiber = yield* Effect.forkChild(
          readAntigravityUsage(writeDirB, 0, sharedWriteCache).pipe(
            Effect.provideService(FileSystem.FileSystem, scanBFs),
          ),
        );
        yield* Deferred.await(scanBMutatedCache);
        yield* Deferred.succeed(releaseScanAWrite, undefined);
        const scanARes = yield* Fiber.join(scanAFiber);
        assert.strictEqual(records(scanARes).length, 1);

        // Before Scan B persists, disk manifest must match only Scan A's written shard and remain coherent.
        const manifestAfterA = yield* assertPersistedCoherence(writePersistPath);
        const writeDirACanon = yield* liveFs.realPath(writeDirA);
        const writeDirBCanon = yield* liveFs.realPath(writeDirB);
        assert.isTrue(
          Object.keys(manifestAfterA.entries).some((key) => key.startsWith(writeDirACanon)),
        );
        assert.isFalse(
          Object.keys(manifestAfterA.entries).some((key) => key.startsWith(writeDirBCanon)),
          "Manifest published by Scan A must not reference unwritten Scan B entries",
        );
        assert.isTrue(sharedWriteCache.dirty);
        assert.isTrue(sharedWriteCache.dirtyShards.size > 0);

        yield* Deferred.succeed(releaseScanB, undefined);
        const scanBRes = yield* Fiber.join(scanBFiber);
        assert.strictEqual(records(scanBRes).length, 4);
        yield* assertPersistedCoherence(writePersistPath);
        const writeRestartDecoded: string[] = [];
        const writeRestarted = yield* readAntigravityUsage(
          [writeDirA, writeDirB],
          0,
          makeAntigravityUsageCache({
            persistPath: writePersistPath,
            onDecode: (file) => writeRestartDecoded.push(file),
          }),
        );
        assert.deepStrictEqual(writeRestartDecoded, []);
        assert.strictEqual(records(writeRestarted).length, 5);

        // 2. Overlapping scan mutates cache DURING shard hydration: newly dirtied shard with
        //    unloaded siblings must also be hydrated and written coherently with the manifest.
        const hydDirA = path.join(root, "oh-a");
        const hydDirB = path.join(root, "oh-b");
        const hydDirC = path.join(root, "oh-c");
        const hydDirD = path.join(root, "oh-d");
        const hydOverlapPersist = path.join(root, "oh-state", ANTIGRAVITY_USAGE_DB_CACHE_FILE);
        const hydOverlapShards = `${hydOverlapPersist}.shards`;
        for (const dir of [hydDirA, hydDirB, hydDirC, hydDirD]) {
          yield* liveFs.makeDirectory(dir, { recursive: true });
        }
        for (let i = 0; i < 10; i++) {
          const hydDirASub = path.join(hydDirA, `sub-${i}`);
          yield* liveFs.makeDirectory(hydDirASub, { recursive: true });
          yield* seedDatabase(path.join(hydDirASub, `oa-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`oa-${i}`, 1780060000 + i, 100 + i, 0),
              ]);
            }),
          );
          yield* seedDatabase(path.join(hydDirB, `ob-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`ob-${i}`, 1780061000 + i, 200 + i, 0),
              ]);
            }),
          );
          const hydDirCSub = path.join(hydDirC, `sub-${i}`);
          yield* liveFs.makeDirectory(hydDirCSub, { recursive: true });
          yield* seedDatabase(path.join(hydDirCSub, `oc-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`oc-${i}`, 1780062000 + i, 300 + i, 0),
              ]);
            }),
          );
          yield* seedDatabase(path.join(hydDirD, `od-${i}.db`), (db) =>
            Effect.gen(function* () {
              yield* createTables(db);
              yield* db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
                0,
                paddedGeneration(`od-${i}`, 1780063000 + i, 400 + i, 0),
              ]);
            }),
          );
        }
        yield* readAntigravityUsage(
          [hydDirA, hydDirB, hydDirC, hydDirD],
          0,
          makeAntigravityUsageCache({ persistPath: hydOverlapPersist }),
        );
        const baseHydManifest = yield* assertPersistedCoherence(hydOverlapPersist);
        const hydACanon = yield* liveFs.realPath(hydDirA);
        const hydBCanon = yield* liveFs.realPath(hydDirB);
        const hydCCanon = yield* liveFs.realPath(hydDirC);
        const hydDCanon = yield* liveFs.realPath(hydDirD);
        const hydBShards = new Set(
          Object.entries(baseHydManifest.entries)
            .filter(([key]) => key.startsWith(hydBCanon))
            .map(([, entry]) => entry.shard),
        );
        const hydDShards = new Set(
          Object.entries(baseHydManifest.entries)
            .filter(([key]) => key.startsWith(hydDCanon))
            .map(([, entry]) => entry.shard),
        );
        const targetA = Object.entries(baseHydManifest.entries).find(
          ([key, entry]) => key.startsWith(hydACanon) && hydBShards.has(entry.shard),
        );
        assert.isDefined(targetA);
        const [targetAPath, { shard: targetAShard }] = targetA!;
        const targetADir = path.dirname(targetAPath);
        const targetC = Object.entries(baseHydManifest.entries).find(
          ([key, entry]) =>
            key.startsWith(hydCCanon) &&
            entry.shard !== targetAShard &&
            hydDShards.has(entry.shard),
        );
        assert.isDefined(targetC);
        const [targetCPath] = targetC!;
        const targetCDir = path.dirname(targetCPath);
        const hydDirCSentinel = path.join(targetCDir, "z-sentinel");
        yield* liveFs.makeDirectory(hydDirCSentinel, { recursive: true });

        yield* seedDatabase(targetAPath, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            paddedGeneration("oa-updated", 1780069000, 777, 0),
          ]),
        );
        yield* seedDatabase(targetCPath, (db) =>
          db.run("INSERT INTO gen_metadata VALUES (?, ?)", [
            1,
            paddedGeneration("oc-updated", 1780069100, 888, 0),
          ]),
        );

        const targetAShardFile = path.join(hydOverlapShards, `shard-${targetAShard}.json`);
        const scanAHydrating = yield* Deferred.make<void>();
        const releaseScanAHyd = yield* Deferred.make<void>();
        const scanBMutatedDuringHyd = yield* Deferred.make<void>();
        const releaseScanBHyd = yield* Deferred.make<void>();
        let gatedHydA = false;
        const sharedHydCache = makeAntigravityUsageCache({ persistPath: hydOverlapPersist });
        const hydScanAFs = FileSystem.FileSystem.of({
          ...liveFs,
          readFileString: (target, encoding) =>
            Effect.gen(function* () {
              if (!gatedHydA && target === targetAShardFile) {
                gatedHydA = true;
                assert.isTrue(sharedHydCache.dirty);
                assert.isTrue(sharedHydCache.dirtyShards.has(targetAShard));
                yield* Deferred.succeed(scanAHydrating, undefined);
                yield* Deferred.await(releaseScanAHyd);
              }
              return yield* liveFs.readFileString(target, encoding);
            }),
        });
        const canonHydCSentinel = yield* liveFs.realPath(hydDirCSentinel);
        const hydScanBFs = FileSystem.FileSystem.of({
          ...liveFs,
          readDirectory: (target) =>
            Effect.gen(function* () {
              if (target === hydDirCSentinel || target === canonHydCSentinel) {
                yield* Deferred.succeed(scanBMutatedDuringHyd, undefined);
                yield* Deferred.await(releaseScanBHyd);
              }
              return yield* liveFs.readDirectory(target);
            }),
        });

        const hydFiberA = yield* Effect.forkChild(
          readAntigravityUsage(targetADir, 0, sharedHydCache).pipe(
            Effect.provideService(FileSystem.FileSystem, hydScanAFs),
          ),
        );
        yield* Deferred.await(scanAHydrating);
        const hydFiberB = yield* Effect.forkChild(
          readAntigravityUsage(targetCDir, 0, sharedHydCache).pipe(
            Effect.provideService(FileSystem.FileSystem, hydScanBFs),
          ),
        );
        yield* Deferred.await(scanBMutatedDuringHyd);
        yield* Deferred.succeed(releaseScanAHyd, undefined);
        yield* Fiber.join(hydFiberA);

        // Immediately after Scan A completes (while Scan B is still paused), disk manifest and shards must be 100% coherent.
        yield* assertPersistedCoherence(hydOverlapPersist);
        yield* Deferred.succeed(releaseScanBHyd, undefined);
        yield* Fiber.join(hydFiberB);
        yield* assertPersistedCoherence(hydOverlapPersist);

        const hydOverlapRestartDecoded: string[] = [];
        const hydOverlapRestarted = yield* readAntigravityUsage(
          [hydDirA, hydDirB, hydDirC, hydDirD],
          0,
          makeAntigravityUsageCache({
            persistPath: hydOverlapPersist,
            onDecode: (file) => hydOverlapRestartDecoded.push(file),
          }),
        );
        assert.deepStrictEqual(hydOverlapRestartDecoded, []);
        assert.strictEqual(records(hydOverlapRestarted).length, 42);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
