import { expect, it } from "@effect/vitest";

import { parseCargoDiagnostics, parseTypeScriptDiagnostics } from "./symbolsAndDiagnostics.ts";

it("parses effect-tsgo locations, severities, and codes", () => {
  const output = [
    String.raw`C:\work\package\src\foo.ts(2,9): error TS2322: Type 'string' is not assignable to type 'number'.`,
    "src/bar.ts(10,8): suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)",
    "error TS18003: No inputs were found in config file.",
    "  Extra context for the previous diagnostic.",
  ].join("\r\n");
  expect(parseTypeScriptDiagnostics(output)).toEqual([
    {
      file: String.raw`C:\work\package\src\foo.ts`,
      line: 2,
      column: 9,
      severity: "error",
      code: "TS2322",
      message: "Type 'string' is not assignable to type 'number'.",
    },
    {
      file: "src/bar.ts",
      line: 10,
      column: 8,
      severity: "suggestion",
      code: "TS377141",
      message: "Add a brand. effect(schemaClassMissingBrand)",
    },
  ]);
});

it("parses Cargo's primary diagnostic spans and skips other events", () => {
  const output = [
    JSON.stringify({ reason: "compiler-artifact" }),
    JSON.stringify({
      reason: "compiler-message",
      message: {
        message: "mismatched types",
        level: "error",
        code: { code: "E0308" },
        spans: [
          { file_name: "src/lib.rs", line_start: 4, column_start: 7, is_primary: true },
          { file_name: "src/lib.rs", line_start: 3, column_start: 3, is_primary: false },
        ],
      },
    }),
    JSON.stringify({
      reason: "compiler-message",
      message: {
        message: "unused variable",
        level: "warning",
        code: null,
        spans: [{ file_name: "src/lib.rs", line_start: 10, column_start: 7, is_primary: true }],
      },
    }),
    '{"reason":',
  ].join("\n");
  expect(parseCargoDiagnostics(output)).toEqual([
    {
      file: "src/lib.rs",
      line: 4,
      column: 7,
      severity: "error",
      code: "E0308",
      message: "mismatched types",
    },
    { file: "src/lib.rs", line: 10, column: 7, severity: "warning", message: "unused variable" },
  ]);
});
