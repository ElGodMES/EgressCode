import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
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
    properties?: Record<string, unknown>;
  };
  const topKeys = Object.keys(schema.properties ?? {});
  const readsSchema = schema.properties?.reads as {
    items?: { properties?: Record<string, unknown> };
  };
  const itemKeys = Object.keys(readsSchema?.items?.properties ?? {});

  for (const alias of ["startLine", "StartLine", "endLine", "EndLine", "maxLines", "MaxLines"]) {
    expect(topKeys).not.toContain(alias);
    expect(itemKeys).not.toContain(alias);
  }
  expect(topKeys).toEqual(
    expect.arrayContaining(["root", "path", "start_line", "end_line", "max_lines", "reads"]),
  );
  expect(itemKeys).toEqual(expect.arrayContaining(["path", "start_line", "end_line", "max_lines"]));
});
