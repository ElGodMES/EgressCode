import { describe, expect, it } from "@effect/vitest";

import {
  detectSymbolLanguage,
  findEnclosingSymbolSpan,
  resolveSymbolTarget,
  scanSymbolSpans,
  type SymbolSpan,
} from "./symbolSpans.ts";

describe("detectSymbolLanguage", () => {
  it("detects supported languages across POSIX and Windows paths", () => {
    expect(detectSymbolLanguage("src/app.ts")).toBe("typescript");
    expect(detectSymbolLanguage("src/App.tsx")).toBe("typescript");
    expect(detectSymbolLanguage("scripts/run.mts")).toBe("typescript");
    expect(detectSymbolLanguage("scripts/run.cts")).toBe("typescript");
    expect(detectSymbolLanguage("web/index.js")).toBe("typescript");
    expect(detectSymbolLanguage("web/View.JSX")).toBe("typescript");
    expect(detectSymbolLanguage("lib/mod.mjs")).toBe("typescript");
    expect(detectSymbolLanguage("lib/mod.cjs")).toBe("typescript");
    expect(detectSymbolLanguage("crates/core/src/lib.rs")).toBe("rust");
    expect(detectSymbolLanguage("cmd/server/main.go")).toBe("go");
    expect(detectSymbolLanguage(String.raw`C:\repo\pkg\worker.py`)).toBe("python");
    expect(detectSymbolLanguage("native/codec.c")).toBe("c-family");
    expect(detectSymbolLanguage("native/codec.h")).toBe("c-family");
    expect(detectSymbolLanguage("native/engine.cc")).toBe("c-family");
    expect(detectSymbolLanguage("native/engine.cpp")).toBe("c-family");
    expect(detectSymbolLanguage("native/engine.cxx")).toBe("c-family");
    expect(detectSymbolLanguage("native/engine.hpp")).toBe("c-family");
    expect(detectSymbolLanguage("jvm/Server.java")).toBe("c-family");
    expect(detectSymbolLanguage("dotnet/Program.cs")).toBe("c-family");
    expect(detectSymbolLanguage("README.md")).toBeUndefined();
    expect(detectSymbolLanguage("package.json")).toBeUndefined();
    expect(detectSymbolLanguage("Makefile")).toBeUndefined();
  });
});

describe("scanSymbolSpans - TypeScript / JavaScript", () => {
  it("computes spans for multiline functions, classes, methods, interfaces, types, enums, and consts", () => {
    const source = [
      "// fake function ignored() {}",
      "export async function processBatch(",
      "  items: ReadonlyArray<string>,",
      "  options: { readonly limit: number },",
      "): Promise<{ readonly total: number }> {",
      "  const localVar = items.length;",
      "  const regex = /\\{[^}]*\\}/;",
      "  const tpl = `fake class Nope { ${localVar} }`;",
      "  return { total: localVar };",
      "}",
      "",
      "export type BatchMode =",
      '  | "fast"',
      '  | "safe";',
      "",
      "export interface Runner {",
      "  run(",
      "    id: string,",
      "  ): Promise<void>;",
      "}",
      "",
      "export class BatchWorker implements Runner {",
      "  async run(id: string): Promise<void> {",
      "    function innerHelper(x: number) {",
      "      return x + 1;",
      "    }",
      "    innerHelper(1);",
      "  }",
      "",
      "  readonly flush = () => {",
      "    return true;",
      "  };",
      "}",
      "",
      "export enum Status {",
      "  Idle,",
      "  Busy,",
      "}",
      "",
      "export const buildTag = (",
      "  name: string,",
      "): { readonly tag: string } => {",
      "  return { tag: name };",
      "};",
      "",
      "const VERSION = 42",
      "const NEXT = 43",
    ].join("\n");

    const spans = scanSymbolSpans("typescript", source);
    const byKey = new Map(spans.map((s) => [s.qualifiedName ?? s.name, s]));

    expect(byKey.get("ignored")).toBeUndefined();
    expect(byKey.get("Nope")).toBeUndefined();
    expect(byKey.get("localVar")).toBeUndefined();

    expect(byKey.get("processBatch")).toMatchObject({
      name: "processBatch",
      kind: "fn",
      startLine: 2,
      endLine: 10,
      depth: 0,
    });
    expect(byKey.get("BatchMode")).toMatchObject({
      name: "BatchMode",
      kind: "type",
      startLine: 12,
      endLine: 14,
      depth: 0,
    });
    expect(byKey.get("Runner")).toMatchObject({
      name: "Runner",
      kind: "interface",
      startLine: 16,
      endLine: 20,
      depth: 0,
    });
    expect(byKey.get("Runner.run")).toMatchObject({
      name: "run",
      qualifiedName: "Runner.run",
      kind: "method",
      startLine: 17,
      endLine: 19,
      depth: 1,
    });
    expect(byKey.get("BatchWorker")).toMatchObject({
      name: "BatchWorker",
      kind: "class",
      startLine: 22,
      endLine: 33,
      depth: 0,
    });
    expect(byKey.get("BatchWorker.run")).toMatchObject({
      name: "run",
      qualifiedName: "BatchWorker.run",
      kind: "method",
      startLine: 23,
      endLine: 28,
      depth: 1,
    });
    expect(byKey.get("BatchWorker.run.innerHelper")).toMatchObject({
      name: "innerHelper",
      qualifiedName: "BatchWorker.run.innerHelper",
      kind: "fn",
      startLine: 24,
      endLine: 26,
      depth: 2,
    });
    expect(byKey.get("BatchWorker.flush")).toMatchObject({
      name: "flush",
      qualifiedName: "BatchWorker.flush",
      kind: "method",
      startLine: 30,
      endLine: 32,
      depth: 1,
    });
    expect(byKey.get("Status")).toMatchObject({
      name: "Status",
      kind: "enum",
      startLine: 35,
      endLine: 38,
      depth: 0,
    });
    expect(byKey.get("buildTag")).toMatchObject({
      name: "buildTag",
      kind: "const",
      startLine: 40,
      endLine: 44,
      depth: 0,
    });
    expect(byKey.get("VERSION")).toMatchObject({
      name: "VERSION",
      kind: "const",
      startLine: 46,
      endLine: 46,
      depth: 0,
    });
    expect(byKey.get("NEXT")).toMatchObject({
      name: "NEXT",
      kind: "const",
      startLine: 47,
      endLine: 47,
      depth: 0,
    });
  });

  it("handles TS inline object return type annotations before the function body brace", () => {
    const source = [
      "export function makePair(a: number): { readonly left: number; readonly right: number } {",
      "  return { left: a, right: a };",
      "}",
    ].join("\n");
    const spans = scanSymbolSpans("typescript", source);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({
      name: "makePair",
      kind: "fn",
      startLine: 1,
      endLine: 3,
      depth: 0,
    });
  });
});

describe("scanSymbolSpans - Rust", () => {
  it("tracks structs, traits, impls, qualified methods, lifetimes, nested comments, and raw strings", () => {
    const source = [
      "/* outer /* nested } fn fake() {} */ still comment */",
      "pub struct Server<'a> {",
      "    pub name: &'a str,",
      "}",
      "",
      "pub struct Wrapper(pub usize);",
      "",
      "pub trait Handler {",
      "    fn handle(",
      "        &self,",
      "        input: &str,",
      "    ) -> usize;",
      "",
      "    fn default_port(&self) -> u16 {",
      "        8080",
      "    }",
      "}",
      "",
      "impl<'a> Handler for Server<'a> {",
      "    fn handle(",
      "        &self,",
      "        input: &str,",
      "    ) -> usize",
      "    where",
      "        'a: 'static,",
      "    {",
      '        let raw = r#"fn ignored() { } } "#;',
      "        let ch = '{';",
      "        input.len() + raw.len() + (ch as usize)",
      "    }",
      "}",
      "",
      "pub mod sub;",
      "pub const MAX_RETRIES: usize = 3;",
    ].join("\n");

    const spans = scanSymbolSpans("rust", source);
    const byKey = new Map(spans.map((s) => [s.qualifiedName ?? s.name, s]));

    expect(byKey.get("fake")).toBeUndefined();
    expect(byKey.get("ignored")).toBeUndefined();

    expect(spans.find((s) => s.kind === "struct" && s.name === "Server")).toMatchObject({
      kind: "struct",
      startLine: 2,
      endLine: 4,
      depth: 0,
    });
    expect(byKey.get("Wrapper")).toMatchObject({
      kind: "struct",
      startLine: 6,
      endLine: 6,
      depth: 0,
    });
    expect(byKey.get("Handler")).toMatchObject({
      kind: "trait",
      startLine: 8,
      endLine: 17,
      depth: 0,
    });
    expect(byKey.get("Handler.handle")).toMatchObject({
      kind: "method",
      qualifiedName: "Handler.handle",
      startLine: 9,
      endLine: 12,
      depth: 1,
    });
    expect(byKey.get("Handler.default_port")).toMatchObject({
      kind: "method",
      qualifiedName: "Handler.default_port",
      startLine: 14,
      endLine: 16,
      depth: 1,
    });
    expect(spans.find((s) => s.kind === "impl" && s.name === "Server")).toMatchObject({
      kind: "impl",
      name: "Server",
      startLine: 19,
      endLine: 31,
      depth: 0,
    });
    expect(byKey.get("Server.handle")).toMatchObject({
      kind: "method",
      qualifiedName: "Server.handle",
      startLine: 20,
      endLine: 30,
      depth: 1,
    });
    expect(byKey.get("sub")).toMatchObject({
      kind: "mod",
      startLine: 33,
      endLine: 33,
      depth: 0,
    });
    expect(byKey.get("MAX_RETRIES")).toMatchObject({
      kind: "const",
      startLine: 34,
      endLine: 34,
      depth: 0,
    });
  });
});

describe("scanSymbolSpans - Go", () => {
  it("tracks funcs, receiver methods, structs, interfaces, type aliases, and raw strings", () => {
    const source = [
      "package server",
      "",
      "type Config struct {",
      "    Port int",
      "}",
      "",
      "type Runner interface {",
      "    Run() error",
      "}",
      "",
      "type UserID string",
      "",
      "func (",
      "    c *Config,",
      ") Address(",
      "    host string,",
      ") (string, error) {",
      "    raw := `func fake() {}`",
      "    return host + raw, nil",
      "}",
      "",
      "func Start(cfg Config) error {",
      "    return nil",
      "}",
    ].join("\n");

    const spans = scanSymbolSpans("go", source);
    const byKey = new Map(spans.map((s) => [s.qualifiedName ?? s.name, s]));

    expect(byKey.get("fake")).toBeUndefined();
    expect(byKey.get("Config")).toMatchObject({
      kind: "struct",
      startLine: 3,
      endLine: 5,
      depth: 0,
    });
    expect(byKey.get("Runner")).toMatchObject({
      kind: "interface",
      startLine: 7,
      endLine: 9,
      depth: 0,
    });
    expect(byKey.get("UserID")).toMatchObject({
      kind: "type",
      startLine: 11,
      endLine: 11,
      depth: 0,
    });
    expect(byKey.get("Config.Address")).toMatchObject({
      name: "Address",
      qualifiedName: "Config.Address",
      kind: "method",
      startLine: 13,
      endLine: 20,
      depth: 0,
    });
    expect(byKey.get("Start")).toMatchObject({
      kind: "fn",
      startLine: 22,
      endLine: 24,
      depth: 0,
    });
  });
});

describe("scanSymbolSpans - Python", () => {
  it("tracks indentation blocks, multiline signatures, docstrings, comments, and nested defs", () => {
    const source = [
      "class Worker(Base):",
      '    """Docstring',
      "def fake_in_docstring():",
      '    """',
      "",
      "    async def process_batch(",
      "        self,",
      "        items: list[str],",
      "    ) -> int:",
      "        total = (",
      "            len(items)",
      "            + 1",
      "        )",
      "# column-0 comment inside method",
      "        return total",
      "",
      "    def reset(self): pass",
      "",
      "def top_level(x):",
      "    def inner(y):",
      "        return x + y",
      "    return inner(1)",
    ].join("\n");

    const spans = scanSymbolSpans("python", source);
    const byKey = new Map(spans.map((s) => [s.qualifiedName ?? s.name, s]));

    expect(byKey.get("fake_in_docstring")).toBeUndefined();
    expect(byKey.get("Worker")).toMatchObject({
      kind: "class",
      startLine: 1,
      endLine: 17,
      depth: 0,
    });
    expect(byKey.get("Worker.process_batch")).toMatchObject({
      name: "process_batch",
      qualifiedName: "Worker.process_batch",
      kind: "method",
      startLine: 6,
      endLine: 15,
      depth: 1,
    });
    expect(byKey.get("Worker.reset")).toMatchObject({
      name: "reset",
      qualifiedName: "Worker.reset",
      kind: "method",
      startLine: 17,
      endLine: 17,
      depth: 1,
    });
    expect(byKey.get("top_level")).toMatchObject({
      kind: "fn",
      startLine: 19,
      endLine: 22,
      depth: 0,
    });
    expect(byKey.get("top_level.inner")).toMatchObject({
      name: "inner",
      qualifiedName: "top_level.inner",
      kind: "fn",
      startLine: 20,
      endLine: 21,
      depth: 1,
    });
  });
});

describe("scanSymbolSpans - C-family", () => {
  it("tracks namespaces, classes, methods, out-of-line C++ methods, and skips control flow", () => {
    const source = [
      "namespace engine {",
      "class Pipeline {",
      "public:",
      "    int run(",
      "        int count",
      "    ) const {",
      "        if (count > 0) {",
      "            return count;",
      "        }",
      "        return 0;",
      "    }",
      "};",
      "",
      "int Pipeline::flush() {",
      "    return 1;",
      "}",
      "}",
    ].join("\n");

    const spans = scanSymbolSpans("c-family", source);
    const byKey = new Map(spans.map((s) => [s.qualifiedName ?? s.name, s]));

    expect(byKey.get("if")).toBeUndefined();
    expect(byKey.get("engine")).toMatchObject({
      kind: "mod",
      startLine: 1,
      endLine: 17,
      depth: 0,
    });
    expect(byKey.get("engine.Pipeline")).toMatchObject({
      kind: "class",
      startLine: 2,
      endLine: 12,
      depth: 1,
    });
    expect(byKey.get("engine.Pipeline.run")).toMatchObject({
      kind: "method",
      name: "run",
      startLine: 4,
      endLine: 11,
      depth: 2,
    });
    expect(byKey.get("engine.Pipeline.flush")).toMatchObject({
      kind: "method",
      name: "flush",
      startLine: 14,
      endLine: 16,
      depth: 1,
    });
  });
});

describe("resolveSymbolTarget & findEnclosingSymbolSpan", () => {
  const spans: ReadonlyArray<SymbolSpan> = [
    {
      name: "Outer",
      kind: "class",
      startLine: 1,
      endLine: 40,
      column: 1,
      depth: 0,
      context: "class Outer {",
    },
    {
      name: "Inner",
      qualifiedName: "Outer.Inner",
      kind: "class",
      startLine: 5,
      endLine: 25,
      column: 3,
      depth: 1,
      context: "  class Inner {",
    },
    {
      name: "run",
      qualifiedName: "Outer.Inner.run",
      kind: "method",
      startLine: 8,
      endLine: 20,
      column: 5,
      depth: 2,
      context: "    run() {",
    },
    {
      name: "run",
      kind: "fn",
      startLine: 45,
      endLine: 55,
      column: 1,
      depth: 0,
      context: "function run() {",
    },
    {
      name: "processBatch",
      kind: "fn",
      startLine: 60,
      endLine: 80,
      column: 1,
      depth: 0,
      context: "function processBatch() {",
    },
    {
      name: "processItem",
      kind: "fn",
      startLine: 82,
      endLine: 90,
      column: 1,
      depth: 0,
      context: "function processItem() {",
    },
  ];

  it("matches by exact qualifiedName, shallowest exact name, suffix, and unambiguous case-insensitive", () => {
    expect(resolveSymbolTarget(spans, "Outer.Inner.run")).toEqual({
      status: "found",
      span: spans[2],
    });
    expect(resolveSymbolTarget(spans, "Outer::Inner::run")).toEqual({
      status: "found",
      span: spans[2],
    });
    // Exact bare name prefers shallowest depth (depth 0 over depth 2)
    expect(resolveSymbolTarget(spans, "run")).toEqual({
      status: "found",
      span: spans[3],
    });
    // Suffix match for Parent.member
    expect(resolveSymbolTarget(spans, "Inner.run")).toEqual({
      status: "found",
      span: spans[2],
    });
    // Case-insensitive exact match when unambiguous
    expect(resolveSymbolTarget(spans, "processbatch")).toEqual({
      status: "found",
      span: spans[4],
    });
  });

  it("returns up to 5 ranked suggestions on miss including typo recovery and ambiguous case-insensitive queries", () => {
    const miss = resolveSymbolTarget(spans, "proccessBatch");
    expect(miss.status).toBe("not_found");
    if (miss.status === "not_found") {
      expect(miss.suggestions.length).toBeGreaterThan(0);
      expect(miss.suggestions.length).toBeLessThanOrEqual(5);
      expect(miss.suggestions[0]?.name).toBe("processBatch");
    }

    const emptyMiss = resolveSymbolTarget(spans, "   ");
    expect(emptyMiss.status).toBe("not_found");
    if (emptyMiss.status === "not_found") {
      expect(emptyMiss.suggestions).toHaveLength(5);
    }

    const ambiguousSpans = scanSymbolSpans("typescript", [
      "export function fooBar() { return 1; }",
      "export function FooBar() { return 2; }",
    ]);
    const ambiguous = resolveSymbolTarget(ambiguousSpans, "foobar");
    expect(ambiguous.status).toBe("not_found");
    if (ambiguous.status === "not_found") {
      expect(ambiguous.suggestions.map((s) => s.name)).toEqual(["fooBar", "FooBar"]);
    }
  });

  it("returns the innermost enclosing symbol span for a line", () => {
    expect(findEnclosingSymbolSpan(spans, 3)).toBe(spans[0]);
    expect(findEnclosingSymbolSpan(spans, 7)).toBe(spans[1]);
    expect(findEnclosingSymbolSpan(spans, 8)).toBe(spans[2]);
    expect(findEnclosingSymbolSpan(spans, 20)).toBe(spans[2]);
    expect(findEnclosingSymbolSpan(spans, 42)).toBeUndefined();
  });
});
