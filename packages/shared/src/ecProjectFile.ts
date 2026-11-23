import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { EcProjectFile, EC_PROJECT_FILE_SCHEMA_URL } from "@egresscode/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const EcProjectFileFromJson = fromLenientJson(EcProjectFile);

const decodeEcProjectFile = Schema.decodeExit(EcProjectFileFromJson);

export function parseEcProjectFile(contents: string): EcProjectFile | null {
  const decoded = decodeEcProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildEcProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(EcProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: EC_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
