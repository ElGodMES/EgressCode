// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime or sub-millisecond mtime, which the cache tests compare.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@egresscode/contracts";
import * as ProviderHost from "@egresscode/provider-core/server/ProviderHost";
import * as HostProcess from "@egresscode/shared/HostProcess";
import * as NodeSqliteClient from "@egresscode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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

        const cache = makeAntigravityUsageCache();
        let inFlight = 0;
        let maxInFlight = 0;
        let entered = 0;
        let reachedConcurrency = yield* Deferred.make<void>();
        const statCalledPaths = new Set<string>();
        const holdFirst = yield* Deferred.make<void>();
        let enableReverseGate = false;

        const instrumentedFs = FileSystem.FileSystem.of({
          ...liveFs,
          readLink: (target) =>
            target === fileSymlink
              ? Effect.succeed(path.join(dir, "b-01.db"))
              : liveFs.readLink(target),
          stat: (target) =>
            Effect.gen(function* () {
              statCalledPaths.add(target);
              const track = path.dirname(target) === dir;
              if (!track) return yield* liveFs.stat(target);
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
                return yield* liveFs.stat(target);
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    inFlight -= 1;
                  }),
                ),
              );
            }),
          realPath: (target) =>
            Effect.gen(function* () {
              if (enableReverseGate) {
                if (target === path.join(dir, "b-03.db")) {
                  yield* Deferred.succeed(holdFirst, undefined);
                } else if (target === path.join(dir, "b-01.db")) {
                  yield* Deferred.await(holdFirst);
                }
              }
              return yield* liveFs.realPath(target);
            }),
        });

        const first = yield* readAntigravityUsage(dir, 0, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, instrumentedFs),
        );
        assert.strictEqual(maxInFlight, 4);
        assert.isFalse(statCalledPaths.has(fileSymlink));
        assert.isFalse(statCalledPaths.has(dirJunction));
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

        // Cache file must not leak prompt text and must leave no temp directories behind.
        const persistedRaw = yield* fileSystem.readFileString(persistPath);
        assert.isFalse(persistedRaw.includes(secretPrompt));
        const cacheDirEntries = yield* fileSystem.readDirectory(cacheDir);
        assert.deepStrictEqual(cacheDirEntries, [ANTIGRAVITY_USAGE_DB_CACHE_FILE]);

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
});
