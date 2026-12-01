// @effect-diagnostics nodeBuiltinImport:off -- Stdio MCP server tests directly exercise Node streams and temp config files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPonytailInstructions,
  filterPonytailSkillBodyForMode,
  handlePonytailMcpMessage,
  resolvePonytailMode,
  runPonytailMcpStdioServer,
} from "./PonytailMcpServer.ts";

describe("PonytailMcpServer protocol", () => {
  it("initializes with prompt and tool capabilities", () => {
    expect(
      handlePonytailMcpMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "ponytail" },
        capabilities: {
          prompts: { listChanged: false },
          tools: { listChanged: false },
        },
      },
    });
  });

  it("lists the ponytail prompt and instructions tool", () => {
    const prompts = handlePonytailMcpMessage({ jsonrpc: "2.0", id: 2, method: "prompts/list" });
    const tools = handlePonytailMcpMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" });

    expect(prompts).toMatchObject({
      id: 2,
      result: {
        prompts: [
          {
            name: "ponytail",
            arguments: [{ name: "mode", required: false }],
          },
        ],
      },
    });
    expect(tools).toMatchObject({
      id: 3,
      result: {
        tools: [
          {
            name: "ponytail_instructions",
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
        ],
      },
    });
  });

  it("returns mode-filtered instructions as a prompt and as structured tool content", () => {
    const prompt = handlePonytailMcpMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "prompts/get",
      params: { name: "ponytail", arguments: { mode: "ultra" } },
    });
    const tool = handlePonytailMcpMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "ponytail_instructions", arguments: { mode: "ultra" } },
    });

    const promptText = (prompt as any)?.result?.messages?.[0]?.content?.text as string;
    expect(promptText).toContain("PONYTAIL MODE ACTIVE");
    expect(promptText).toContain("level: ultra");
    expect(promptText).toContain("YAGNI extremist");
    expect(promptText).not.toContain("Build what's asked, but name the lazier alternative");

    expect(tool).toMatchObject({
      id: 5,
      result: {
        structuredContent: { mode: "ultra" },
        content: [{ type: "text" }],
      },
    });
    expect((tool as any)?.result?.structuredContent?.instructions).toBe(promptText);
  });

  it("uses full mode by default and rejects modes outside the MCP schema", () => {
    const tool = handlePonytailMcpMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "ponytail_instructions", arguments: {} },
    });
    expect((tool as any)?.result?.structuredContent?.mode).toBe("full");

    expect(
      handlePonytailMcpMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "ponytail_instructions", arguments: { mode: "off" } },
      }),
    ).toMatchObject({
      id: 7,
      error: { code: -32602 },
    });
  });

  it("ignores notifications and reports unknown request methods", () => {
    expect(
      handlePonytailMcpMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined();
    expect(handlePonytailMcpMessage({ jsonrpc: "2.0", id: 8, method: "missing" })).toMatchObject({
      id: 8,
      error: { code: -32601 },
    });
  });

  it("validates JSON-RPC 2.0 envelope, id types, responses, and additionalProperties", () => {
    expect(handlePonytailMcpMessage({ id: 9, method: "ping" })).toMatchObject({
      id: 9,
      error: { code: -32600 },
    });
    expect(handlePonytailMcpMessage({ jsonrpc: "1.0", id: 10, method: "ping" })).toMatchObject({
      id: 10,
      error: { code: -32600 },
    });
    expect(handlePonytailMcpMessage({ jsonrpc: "2.0", id: true, method: "ping" })).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    expect(handlePonytailMcpMessage({ jsonrpc: "2.0", id: {}, method: "ping" })).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    expect(
      handlePonytailMcpMessage({ jsonrpc: "2.0", id: Number.POSITIVE_INFINITY, method: "ping" }),
    ).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    expect(handlePonytailMcpMessage({ jsonrpc: "2.0", id: 1, result: {} })).toBeUndefined();
    expect(
      handlePonytailMcpMessage({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "boom" },
      }),
    ).toBeUndefined();

    expect(
      handlePonytailMcpMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "prompts/get",
        params: { name: "ponytail", arguments: { mode: "full", extra: 1 } },
      }),
    ).toMatchObject({
      id: 11,
      error: { code: -32602 },
    });
    expect(
      handlePonytailMcpMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "ponytail_instructions", arguments: { mode: "full", extra: 1 } },
      }),
    ).toMatchObject({
      id: 12,
      error: { code: -32602 },
    });
  });
});

describe("ponytail mode resolution", () => {
  it("reads PONYTAIL_DEFAULT_MODE case-insensitively on win32 and bounded config.json", () => {
    expect(
      resolvePonytailMode(undefined, {
        platform: "win32",
        env: { ponytail_default_mode: "ultra" },
      }),
    ).toBe("ultra");

    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ponytail-cfg-"));
    try {
      const configDir = NodePath.join(tempRoot, "ponytail");
      NodeFS.mkdirSync(configDir, { recursive: true });
      const configPath = NodePath.join(configDir, "config.json");
      NodeFS.writeFileSync(configPath, JSON.stringify({ defaultMode: "lite" }), "utf8");

      expect(
        resolvePonytailMode(undefined, {
          platform: "win32",
          env: { xdg_config_home: tempRoot },
        }),
      ).toBe("lite");

      const oversized = JSON.stringify({ defaultMode: "ultra", pad: "x".repeat(70 * 1024) });
      NodeFS.writeFileSync(configPath, oversized, "utf8");
      expect(
        resolvePonytailMode(undefined, {
          platform: "linux",
          env: { XDG_CONFIG_HOME: tempRoot },
        }),
      ).toBe("full");

      NodeFS.writeFileSync(configPath, JSON.stringify({ defaultMode: "ultra" }), "utf8");
      expect(
        resolvePonytailMode(undefined, {
          platform: "win32",
          env: { appdata: tempRoot },
        }),
      ).toBe("ultra");

      NodeFS.rmSync(configPath, { force: true });
      NodeFS.mkdirSync(configPath, { recursive: true });
      expect(
        resolvePonytailMode(undefined, {
          platform: "linux",
          env: { XDG_CONFIG_HOME: tempRoot },
        }),
      ).toBe("full");
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("runPonytailMcpStdioServer", () => {
  it("handles chunked messages, trailing EOF line without newline, malformed JSON, and slow flush", async () => {
    const input = new NodeStream.PassThrough();
    const chunks: string[] = [];
    const pendingFlushes: Array<() => void> = [];
    let flushesCompleted = 0;
    const output = new NodeStream.Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString("utf8"));
        pendingFlushes.push(() => {
          flushesCompleted += 1;
          callback();
        });
      },
    });

    let resolved = false;
    const serverPromise = runPonytailMcpStdioServer(input, output).then(() => {
      resolved = true;
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"pi');
    input.write('ng"}\n{not-json}\n');
    input.end('{"jsonrpc":"2.0","id":2,"method":"ping"}');

    await Promise.resolve();
    await Promise.resolve();
    expect(pendingFlushes.length).toBe(1);
    expect(resolved).toBe(false);

    for (let index = 0; index < 3; index += 1) {
      expect(pendingFlushes.length).toBeGreaterThan(0);
      expect(resolved).toBe(false);
      pendingFlushes.shift()?.();
      await new Promise<void>((resolveFlush) => {
        process.nextTick(resolveFlush);
      });
    }

    await serverPromise;
    expect(resolved).toBe(true);
    expect(flushesCompleted).toBe(3);
    const messages = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
  });

  it("rejects oversized lines above 1 MiB and recovers for subsequent requests", async () => {
    const input = new NodeStream.PassThrough();
    const chunks: string[] = [];
    const output = new NodeStream.Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString("utf8"));
        callback();
      },
    });

    const serverPromise = runPonytailMcpStdioServer(input, output);
    const hugeChunk = "a".repeat(600 * 1024);
    input.write(hugeChunk);
    input.write(hugeChunk);
    input.write("\n");
    input.end('{"jsonrpc":"2.0","id":3,"method":"ping"}\n');

    await serverPromise;
    const messages = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toEqual([
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Request line exceeds maximum size." },
      },
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
  });

  it("handles output EPIPE errors without unhandled rejection", async () => {
    const input = new NodeStream.PassThrough();
    const output = new NodeStream.PassThrough();
    const serverPromise = runPonytailMcpStdioServer(input, output);
    const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    output.emit("error", epipe);
    await expect(serverPromise).resolves.toBeUndefined();
  });

  it("handles output write EPIPE errors after stdin EOF without unhandled error", async () => {
    const input = new NodeStream.PassThrough();
    const output = new NodeStream.Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
      },
    });
    const serverPromise = runPonytailMcpStdioServer(input, output);
    input.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');

    await expect(serverPromise).resolves.toBeUndefined();
    await new Promise<void>((resolve) => {
      process.nextTick(() => {
        process.nextTick(resolve);
      });
    });
    expect(output.listenerCount("error")).toBe(0);
  });
});

describe("ponytail instruction filtering", () => {
  it("keeps only the selected intensity row and worked example", () => {
    const body = [
      "| Level | What change |",
      "|-------|------------|",
      "| **lite** | Lite row. |",
      "| **full** | Full row. |",
      "| **ultra** | Ultra row. |",
      '- lite: "Lite example."',
      '- full: "Full example."',
      '- ultra: "Ultra example."',
      "- No unrequested abstractions: keep this rule.",
    ].join("\n");

    const filtered = filterPonytailSkillBodyForMode(body, "full");
    expect(filtered).toContain("Full row.");
    expect(filtered).toContain("Full example.");
    expect(filtered).toContain("No unrequested abstractions");
    expect(filtered).not.toContain("Lite row.");
    expect(filtered).not.toContain("Ultra example.");
  });

  it("builds instructions headed by the active mode", () => {
    expect(buildPonytailInstructions("lite")).toContain("level: lite");
    expect(buildPonytailInstructions("lite")).toContain("# Ponytail");
  });
});
