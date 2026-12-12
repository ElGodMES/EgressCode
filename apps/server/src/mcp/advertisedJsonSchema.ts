import * as Context from "effect/Context";
import * as Predicate from "effect/Predicate";
import { Tool } from "effect/ai";

/**
 * Parameter keys accepted at runtime as compatibility aliases (for example camelCase / PascalCase
 * spellings) that should be omitted from the JSON Schema advertised to models.
 */
export class UnadvertisedAliases extends Context.Service<
  UnadvertisedAliases,
  ReadonlySet<string>
>()("ec/mcp/advertisedJsonSchema/UnadvertisedAliases") {}

type Json = unknown;
type JsonObject = { [key: string]: Json };

const isNullSchema = (value: Json) =>
  Predicate.isObject(value) && value.type === "null" && Object.keys(value).length === 1;

const isBareAnyOf = (value: Json): value is { anyOf: Array<Json> } =>
  Predicate.isObject(value) && Array.isArray(value.anyOf) && Object.keys(value).length === 1;

// A `Schema.fromJsonString` fallback. Advertised beside object shapes, it invites stringified input.
const isJsonStringSchema = (value: Json) =>
  Predicate.isObject(value) &&
  value.type === "string" &&
  value.contentMediaType === "application/json";

const SAFE_INTEGER_BOUNDS: Record<string, number> = {
  maximum: Number.MAX_SAFE_INTEGER,
  minimum: Number.MIN_SAFE_INTEGER,
};

// Gemini rejects function declarations whose enums hold anything but strings.
const isNonStringEnum = (key: string, value: Json) =>
  key === "enum" && Array.isArray(value) && value.some((item) => typeof item !== "string");

const tagOf = (branch: JsonObject, key: string): Json => {
  const property = Predicate.isObject(branch.properties) ? branch.properties[key] : undefined;
  return Predicate.isObject(property) && Array.isArray(property.enum) && property.enum.length === 1
    ? property.enum[0]
    : undefined;
};

/** One object for a tagged union of objects: each property once, the tag listing every value. */
const mergeTaggedObjects = (branches: ReadonlyArray<Json>): JsonObject | undefined => {
  if (branches.length < 2) return undefined;
  const objects = branches.filter(
    (branch): branch is JsonObject & { properties: JsonObject } =>
      Predicate.isObject(branch) &&
      branch.type === "object" &&
      Predicate.isObject(branch.properties),
  );
  if (objects.length !== branches.length) return undefined;
  const tag = Object.keys(objects[0]!.properties).find((key) => {
    const values = objects.map((object) => tagOf(object, key));
    return values.every((value) => value !== undefined) && new Set(values).size === values.length;
  });
  if (tag === undefined) return undefined;
  const properties: JsonObject = {
    [tag]: { type: "string", enum: objects.map((object) => tagOf(object, tag)) },
  };
  for (const object of objects) {
    for (const [name, property] of Object.entries(object.properties)) {
      if (name === tag) continue;
      const seen = properties[name];
      if (seen === undefined) properties[name] = property;
      else if (JSON.stringify(seen) !== JSON.stringify(property)) {
        const options = Predicate.isObject(seen) && isBareAnyOf(seen) ? seen.anyOf : [seen];
        if (!options.some((option) => JSON.stringify(option) === JSON.stringify(property)))
          properties[name] = { anyOf: [...options, property] };
      }
    }
  }
  const [first = [], ...others] = objects.map((object) =>
    Array.isArray(object.required) ? object.required : [],
  );
  const requiredByAll = first.filter(
    (name) => name !== tag && others.every((required) => required.includes(name)),
  );
  return { type: "object", properties, required: [tag, ...requiredByAll] };
};

const PLAIN_OBJECT_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "allOf",
  "$defs",
  "title",
  "description",
]);

const hasEvaluationOrReferenceDependencies = (schema: Json): boolean => {
  if (Array.isArray(schema)) return schema.some(hasEvaluationOrReferenceDependencies);
  return (
    Predicate.isObject(schema) &&
    (Object.hasOwn(schema, "unevaluatedProperties") ||
      Object.hasOwn(schema, "$dynamicRef") ||
      Object.hasOwn(schema, "$recursiveRef") ||
      (typeof schema.$ref === "string" && !/^#\/\$defs\/[\w-]+$/u.test(schema.$ref)) ||
      Object.values(schema).some(hasEvaluationOrReferenceDependencies))
  );
};

const hasRedundantObjectBranch = (schema: JsonObject) => {
  if (
    schema.type !== "object" ||
    !Object.keys(schema).every((key) => PLAIN_OBJECT_SCHEMA_KEYS.has(key))
  )
    return false;
  if (!Array.isArray(schema.allOf) || schema.allOf.length !== 1) return false;
  const [branch] = schema.allOf;
  return (
    Predicate.isObject(branch) &&
    Object.keys(branch).length === 2 &&
    branch.type === "object" &&
    Predicate.isObject(branch.additionalProperties) &&
    Object.keys(branch.additionalProperties).length === 0
  );
};

const compact = (
  schema: Json,
  optional: boolean,
  unadvertisedAliases: ReadonlySet<string> | undefined,
  omitRedundantObjectBranches: boolean,
): Json => {
  if (Array.isArray(schema))
    return schema.map((item) =>
      compact(item, false, unadvertisedAliases, omitRedundantObjectBranches),
    );
  if (!Predicate.isObject(schema)) return schema;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  let result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "allOf" && omitRedundantObjectBranches && hasRedundantObjectBranch(schema))
      continue;
    if (key === "additionalProperties" && value === true) continue;
    if (SAFE_INTEGER_BOUNDS[key] === value) continue;
    if (isNonStringEnum(key, value)) continue;
    if (key === "properties" && Predicate.isObject(value)) {
      result[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => !unadvertisedAliases?.has(name))
          .map(([name, property]) => [
            name,
            compact(
              property,
              !required.has(name),
              unadvertisedAliases,
              omitRedundantObjectBranches,
            ),
          ]),
      );
      continue;
    }
    if (key === "required" && Array.isArray(value) && unadvertisedAliases !== undefined) {
      const filtered = value.filter(
        (name) => typeof name !== "string" || !unadvertisedAliases.has(name),
      );
      if (filtered.length > 0) result[key] = filtered;
      continue;
    }
    result[key] = compact(value, false, unadvertisedAliases, omitRedundantObjectBranches);
  }
  if (Array.isArray(result.anyOf)) {
    const branches = result.anyOf
      .flatMap((branch) => (isBareAnyOf(branch) ? branch.anyOf : [branch]))
      .filter((branch) => !(optional && isNullSchema(branch)) && !isJsonStringSchema(branch));
    const { anyOf: _anyOf, ...rest } = result;
    const only = branches.length === 1 ? branches[0] : mergeTaggedObjects(branches);
    result = Predicate.isObject(only) ? { ...only, ...rest } : { ...rest, anyOf: branches };
  }
  return result;
};

/**
 * The input schema Egress Code advertises for a tool. Drops JSON noise (`additionalProperties: true`,
 * safe-integer bounds, nested `anyOf`, JSON-string fallbacks, optional `null` branches, and
 * `UnadvertisedAliases`) and merges tagged object unions. Decoding still uses the full schema.
 */
export const advertisedJsonSchema = (tool: Tool.Any) => {
  const schema = Tool.getJsonSchema(tool);
  // A permissive branch can mark properties as evaluated or be a reference target.
  return compact(
    schema,
    false,
    Context.getOrUndefined(tool.annotations, UnadvertisedAliases),
    !hasEvaluationOrReferenceDependencies(schema),
  ) as ReturnType<typeof Tool.getJsonSchema>;
};
