import { MAX_VERIFICATION_EVIDENCE_PER_ITEM } from "@egresscode/contracts";
import {
  DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  MAX_THREAD_SCRATCHPAD_WS_LIMIT,
} from "@egresscode/shared/scratchpad";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import {
  LessonToolkit,
  MAX_READ_LIMIT,
  MAX_READ_MAX_BYTES,
  MIN_READ_MAX_BYTES,
} from "./toolkits/lesson/tools.ts";
import { ReviewToolkit } from "./toolkits/review/tools.ts";
import { ScratchpadToolkit } from "./toolkits/scratchpad/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import {
  MAX_BATCH_READ_SLICES,
  MAX_DIFF_MAX_LINES,
  MAX_READ_LINES,
} from "./toolkits/workspace/limits.ts";
import { WorkspaceToolkit } from "./toolkits/workspace/tools.ts";

it("drops JSON noise, merges tagged unions, and keeps null where it is required", () => {
  const Every = Schema.Struct({ ms: Schema.Int });
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      threadId: Schema.optional(Schema.NullOr(Schema.String)),
      beforeRunId: Schema.NullOr(Schema.String),
      limit: Schema.optional(Schema.Int),
      every: Schema.Union([Every, Schema.fromJsonString(Every)]),
      target: Schema.optional(
        Schema.NullOr(
          Schema.Union([
            Schema.Struct({ kind: Schema.Literal("url"), url: Schema.String }),
            Schema.Struct({ kind: Schema.Literal("number"), number: Schema.Int }),
          ]),
        ),
      ),
    }),
  });

  expect(advertisedJsonSchema(tool)).toEqual({
    type: "object",
    properties: {
      threadId: { type: "string" },
      beforeRunId: { anyOf: [{ type: "string" }, { type: "null" }] },
      limit: { type: "integer" },
      every: { type: "object", properties: { ms: { type: "integer" } }, required: ["ms"] },
      target: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["url", "number"] },
          url: { type: "string" },
          number: { type: "integer" },
        },
        required: ["kind"],
      },
    },
    required: ["beforeRunId", "every"],
  });
});

const permissiveObjectBranch = { type: "object", additionalProperties: {} };

it("drops only the redundant object branch from the advertised candidate selector", () => {
  const tool = ReviewToolkit.tools.ec_verify_diff;
  const raw = Tool.getJsonSchema(tool) as {
    properties: { candidate: { allOf?: unknown } };
  };
  const { allOf, ...expected } = raw.properties.candidate;
  expect(allOf).toEqual([permissiveObjectBranch]);
  expect(advertisedJsonSchema(tool).properties).toHaveProperty("candidate", expected);

  const decode = Schema.decodeUnknownOption(tool.parametersSchema);
  const candidate = { receiptId: "a".repeat(64) };
  expect(decode({ candidate })).toMatchObject({ _tag: "Some", value: { candidate } });
  expect(decode({ candidate: { ...candidate, fallback: true } })).toMatchObject({
    _tag: "None",
  });
  expect(decode({ candidate: { receiptId: "invalid" } })).toMatchObject({ _tag: "None" });
});

it.each([
  ["object type imposed by the branch", { allOf: [permissiveObjectBranch] }],
  [
    "constrained additional properties",
    { type: "object", allOf: [{ type: "object", additionalProperties: { type: "string" } }] },
  ],
  [
    "an annotated branch",
    { type: "object", allOf: [{ ...permissiveObjectBranch, description: "Arbitrary metadata" }] },
  ],
  ["multiple branches", { type: "object", allOf: [permissiveObjectBranch, { required: ["id"] }] }],
  [
    "composition on the same object",
    {
      type: "object",
      allOf: [permissiveObjectBranch],
      oneOf: [{ required: ["id"] }, { required: ["name"] }],
    },
  ],
  [
    "a reference into the branch",
    {
      type: "object",
      allOf: [permissiveObjectBranch],
      properties: { entry: { $ref: "#/allOf/0" } },
    },
  ],
  [
    "additionalProperties annotations consumed through a reference",
    {
      type: "object",
      properties: {
        entry: { $ref: "#/$defs/entry", unevaluatedProperties: false },
      },
      $defs: {
        entry: { type: "object", allOf: [permissiveObjectBranch] },
      },
    },
  ],
])("preserves allOf with %s", (_case, parameters) => {
  const tool = Tool.dynamic("example", { parameters });

  expect(advertisedJsonSchema(tool)).toEqual(parameters);
});

it("advertises only string enum values, which Gemini requires", () => {
  const enumValues: Array<unknown> = [];
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (typeof node !== "object" || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) enumValues.push(...value);
      else collect(value);
    }
  };
  collect(advertisedJsonSchema(ThemeToolkit.tools.ec_theme_set));

  expect(enumValues.filter((value) => typeof value !== "string")).toEqual([]);
});

it("omits UnadvertisedAliases from top-level and nested object properties", () => {
  const schema = advertisedJsonSchema(WorkspaceToolkit.tools.ec_ws_read) as {
    properties?: Record<string, Record<string, unknown>>;
  };
  const topProperties = schema.properties ?? {};
  const topKeys = Object.keys(topProperties);
  const readsSchema = topProperties.reads as {
    maxItems?: number;
    items?: { properties?: Record<string, Record<string, unknown>> };
  };
  const itemProperties = readsSchema?.items?.properties ?? {};
  const itemKeys = Object.keys(itemProperties);

  for (const alias of [
    "startLine",
    "StartLine",
    "endLine",
    "EndLine",
    "maxLines",
    "MaxLines",
    "contextLines",
  ]) {
    expect(topKeys).not.toContain(alias);
    expect(itemKeys).not.toContain(alias);
  }
  expect(topKeys).toEqual(
    expect.arrayContaining([
      "root",
      "path",
      "start_line",
      "end_line",
      "max_lines",
      "symbol",
      "context_lines",
      "force",
      "reads",
    ]),
  );
  expect(itemKeys).toEqual(
    expect.arrayContaining([
      "path",
      "start_line",
      "end_line",
      "max_lines",
      "symbol",
      "context_lines",
      "force",
    ]),
  );

  expect(topProperties.max_lines).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_READ_LINES,
  });
  expect(itemProperties.max_lines).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_READ_LINES,
  });
  expect(readsSchema.maxItems).toBe(MAX_BATCH_READ_SLICES);
  expect(topProperties.symbol).toMatchObject({ type: "string", minLength: 1, maxLength: 256 });
  expect(itemProperties.symbol).toMatchObject({ type: "string", minLength: 1, maxLength: 256 });
  expect(topProperties.context_lines).toMatchObject({ type: "integer", minimum: 0, maximum: 20 });
  expect(itemProperties.context_lines).toMatchObject({ type: "integer", minimum: 0, maximum: 20 });
  expect(topProperties.force).toMatchObject({ type: "boolean" });
  expect(itemProperties.force).toMatchObject({ type: "boolean" });

  const decodeRead = Schema.decodeUnknownSync(WorkspaceToolkit.tools.ec_ws_read.parametersSchema);
  expect(
    decodeRead({
      path: "src/app.ts",
      startLine: 2,
      EndLine: 8,
      MaxLines: 3,
      reads: [{ path: "src/b.ts", StartLine: 4, endLine: 9, maxLines: 2 }],
    }),
  ).toMatchObject({
    startLine: 2,
    EndLine: 8,
    MaxLines: 3,
    reads: [{ StartLine: 4, endLine: 9, maxLines: 2 }],
  });
  expect(
    decodeRead({
      path: "src/app.ts",
      symbol: "run",
      contextLines: 3,
      force: true,
      reads: [{ path: "src/b.ts", symbol: "helper", contextLines: 2, force: false }],
    }),
  ).toMatchObject({
    path: "src/app.ts",
    symbol: "run",
    contextLines: 3,
    force: true,
    reads: [{ path: "src/b.ts", symbol: "helper", contextLines: 2, force: false }],
  });
});

it("advertises aligned workspace, lesson, scratchpad, and checklist schema bounds", () => {
  const propertiesOf = (tool: Parameters<typeof advertisedJsonSchema>[0]) =>
    ((advertisedJsonSchema(tool) as { properties?: Record<string, Record<string, unknown>> })
      .properties ?? {}) as Record<string, Record<string, unknown>>;

  const diffProps = propertiesOf(WorkspaceToolkit.tools.ec_diff);
  expect(diffProps.maxLines).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_DIFF_MAX_LINES,
  });
  expect(diffProps.paths).toMatchObject({ maxItems: 200 });
  expect(diffProps.force).toMatchObject({ type: "boolean" });
  expect(diffProps.baseSha).toBeUndefined();
  const decodeDiff = Schema.decodeUnknownSync(WorkspaceToolkit.tools.ec_diff.parametersSchema);
  expect(decodeDiff({ baseSha: "abc123", force: true })).toMatchObject({
    baseSha: "abc123",
    force: true,
  });

  const lessonReadProps = propertiesOf(LessonToolkit.tools.ec_lesson_read);
  expect(lessonReadProps.limit).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_READ_LIMIT,
  });
  expect(lessonReadProps.maxBytes).toMatchObject({
    type: "integer",
    minimum: MIN_READ_MAX_BYTES,
    maximum: MAX_READ_MAX_BYTES,
  });

  const lessonAddProps = propertiesOf(LessonToolkit.tools.ec_lesson_add);
  expect(lessonAddProps.text).toMatchObject({
    type: "string",
    minLength: 1,
    maxLength: 500,
  });

  const scratchpadProps = propertiesOf(ScratchpadToolkit.tools.ec_scratchpad);
  expect(scratchpadProps.maxBytes).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: DEFAULT_SCRATCHPAD_READ_MAX_BYTES,
  });
  expect(scratchpadProps.limit).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
  });
  expect(scratchpadProps.tail).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: MAX_THREAD_SCRATCHPAD_WS_LIMIT,
  });
  expect(scratchpadProps.files).toMatchObject({ maxItems: 100 });
  expect(scratchpadProps.note).toMatchObject({
    type: "string",
    maxLength: MAX_TEAM_SCRATCHPAD_FILE_BYTES,
  });

  const checklistSchema = advertisedJsonSchema(ScratchpadToolkit.tools.ec_checklist) as {
    allOf?: unknown;
    properties: {
      verificationEvidence: unknown;
      items: { items: { properties: { verificationEvidence: unknown } } };
      files: unknown;
    };
    $defs: Record<string, unknown>;
  };
  const checklistProps = checklistSchema.properties;
  expect(checklistSchema.allOf).toBeUndefined();
  expect(checklistProps.verificationEvidence).toEqual({ $ref: "#/$defs/Evidence" });
  expect(checklistProps.items.items.properties.verificationEvidence).toEqual({
    $ref: "#/$defs/Evidence",
  });
  expect(checklistSchema.$defs.Evidence).toMatchObject({
    type: "array",
    maxItems: MAX_VERIFICATION_EVIDENCE_PER_ITEM,
  });
  expect(checklistProps.files).toMatchObject({ maxItems: 100 });
});
