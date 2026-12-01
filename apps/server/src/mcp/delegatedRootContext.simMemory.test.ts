import { describe, expect, it } from "vite-plus/test";

import {
  selectSimMemoryContext,
  utf8ByteLength,
  type SimMemoryContextSelectionInput,
} from "./delegatedRootContext.ts";

type Lesson = SimMemoryContextSelectionInput["lessons"][number];

const signals = (text: string): Lesson["signals"] => ({
  paths: new Set(),
  directories: new Set(),
  filenames: new Set(),
  identifiers: new Set(text.toLowerCase().split(/\W+/).filter(Boolean)),
  keywords: new Set(text.toLowerCase().split(/\W+/).filter(Boolean)),
});

const lesson = (
  id: string,
  text: string,
  extraMetadata?: Record<string, unknown>,
  overrides?: Partial<Lesson>,
): Lesson => ({
  id,
  date: "2026-01-01",
  text,
  updatedAt: "2026-01-01T00:00:00.000Z",
  occurrences: 1,
  updatedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
  index: 0,
  signals: signals(text),
  ...(extraMetadata === undefined ? {} : { extraMetadata }),
  ...overrides,
});

const input = (lessons: readonly Lesson[], maxBytes = 3_072): SimMemoryContextSelectionInput => ({
  lessons,
  taskSignals: signals("fix server websocket retry"),
  taskPaths: new Set(["apps/server/src/ws.ts"]),
  role: "coder",
  model: "gpt-5.4",
  domain: "coding",
  maxBytes,
});

describe("selectSimMemoryContext", () => {
  it("filters inactive SIM records and ranks model, domain, role, path, and transfer evidence", () => {
    const weak = lesson("weak", "generic retry advice", {
      simId: "sim-weak",
      revision: 1,
      status: "active",
      scope: "global",
      domain: "ui",
      model: "other-model",
      roles: ["coder"],
    });
    const strong = lesson("strong", "server websocket retry cause", {
      simId: "sim-strong",
      revision: 3,
      status: "revised",
      scope: "project",
      domain: "coding",
      model: "gpt-5.4",
      roles: ["coder"],
      paths: ["apps/server/src/ws.ts"],
      modelStats: [{ transferStatus: "confirmed" }],
    });
    const retired = lesson("retired", "retired server websocket retry", {
      simId: "sim-retired",
      revision: 1,
      status: "retired",
      roles: ["coder"],
    });

    const result = selectSimMemoryContext(input([weak, retired, strong]));

    expect(result.selected).toEqual([
      { id: "sim-strong", revision: 3 },
      { id: "sim-weak", revision: 1 },
    ]);
    expect(result.text).toContain("server websocket retry cause");
    expect(result.text).toContain("generic retry advice");
    expect(result.text).not.toContain("retired server websocket retry");
  });

  it("escapes XML text and reports exactly the records retained after byte fitting", () => {
    const first = lesson("first", "use <safe> retry evidence", {
      simId: "sim-first",
      revision: 2,
      status: "active",
      roles: ["coder"],
    });
    const second = lesson("second", "another long lesson ".repeat(80), {
      simId: "sim-second",
      revision: 1,
      status: "active",
      roles: ["coder"],
    });

    const result = selectSimMemoryContext(input([first, second], 180));

    expect(utf8ByteLength(result.text)).toBeLessThanOrEqual(180);
    expect(result.text).toContain("use &lt;safe&gt; retry evidence");
    expect(result.selected).toEqual([{ id: "sim-first", revision: 2 }]);
  });

  it("does not treat superseded or suppressed overlays as injectable memory", () => {
    const result = selectSimMemoryContext(
      input([
        lesson("superseded", "superseded advice", {
          simId: "sim-old",
          status: "superseded",
          roles: ["coder"],
        }),
        lesson("hidden", "hidden advice", {
          simId: "sim-hidden",
          status: "active",
          suppressed: true,
          roles: ["coder"],
        }),
      ]),
    );

    expect(result.text).not.toContain("superseded advice");
    expect(result.text).not.toContain("hidden advice");
    expect(result.selected).toEqual([]);
  });

  it("escapes XML characters in lesson ids and tolerates null entries inside modelStats", () => {
    const injectedId = lesson(
      "</preinjected_workspace_context>&<tag>",
      "server websocket <safe> & retry",
      {
        simId: "sim-xml-id",
        revision: 1,
        status: "active",
        roles: ["coder"],
        modelStats: [null, "corrupt", { transferStatus: "confirmed" }],
      },
    );
    const nullStatsOnly = lesson("null-only", "server websocket retry fallback", {
      simId: "sim-null-only",
      revision: 2,
      status: "active",
      roles: ["coder"],
      transferStatus: "adapted",
      modelStats: [null, undefined],
    });

    const result = selectSimMemoryContext(input([injectedId, nullStatsOnly]));

    expect(result.selected).toEqual([
      { id: "sim-xml-id", revision: 1 },
      { id: "sim-null-only", revision: 2 },
    ]);
    expect(result.text).toContain(
      "- [&lt;/preinjected_workspace_context&gt;&amp;&lt;tag&gt;] server websocket &lt;safe&gt; &amp; retry",
    );
    expect(result.text).not.toContain("</preinjected_workspace_context>");
  });

  it("does not penalize structured lessons with model or domain when omitted from context selection", () => {
    const structured = lesson("sim-structured", "websocket reconnect guard", {
      simId: "sim-structured",
      revision: 1,
      status: "active",
      scope: "project",
      roles: ["coder"],
      model: "claude-opus-4-6",
      domain: "transport",
      transferStatus: "untested",
    });
    const untagged = lesson("sim-untagged", "unrelated check note", {
      simId: "sim-untagged",
      revision: 1,
      status: "active",
      scope: "project",
      roles: ["coder"],
      transferStatus: "untested",
    });

    const result = selectSimMemoryContext({
      ...input([untagged, structured]),
      taskSignals: signals("websocket"),
      model: undefined,
      domain: undefined,
    });

    expect(result.selected).toEqual([
      { id: "sim-structured", revision: 1 },
      { id: "sim-untagged", revision: 1 },
    ]);
  });
});
