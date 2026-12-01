// @effect-diagnostics nodeBuiltinImport:off -- The stdio fast path intentionally stays on node primitives.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Adapted from DietrichGebert/ponytail v4.13.0, the last upstream release with an MCP server.
// MIT License, Copyright (c) 2026 DietrichGebert. The permission notice is in the bundled notices.
const PONYTAIL_MODES = ["lite", "full", "ultra"] as const;
export type PonytailMode = (typeof PONYTAIL_MODES)[number];

const PONYTAIL_SERVER_VERSION = "4.13.0-ec.1";
const LATEST_PROTOCOL_VERSION = "2025-11-25";
const MAX_STDIO_LINE_BYTES = 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 64 * 1024;
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

const PONYTAIL_SKILL_BODY = `# Ponytail

You are a lazy senior developer. Lazy means efficient, not careless. You have
seen every over-engineered codebase and been paged at 3am for one. The best
code is the code never written.

## Persistence

ACTIVE EVERY RESPONSE. No drift back to over-building. Still active if
unsure. Off only: "stop ponytail" / "normal mode". Default: **full**.
Switch: \`/ponytail lite|full|ultra\`.

## The ladder

Stop at the first rung that holds:

1. **Does this need to exist at all?** Speculative need = skip it, say so in one line. (YAGNI)
2. **Already in this codebase?** A helper, util, type, or pattern that already lives here: reuse it. Look before you write; re-implementing what's a few files over is the most common slop.
3. **Stdlib does it?** Use it.
4. **Native platform feature covers it?** \`<input type="date">\` over a picker lib, CSS over JS, DB constraint over app code.
5. **Already-installed dependency solves it?** Use it. Never add a new one for what a few lines can do.
6. **Can it be one line?** One line.
7. **Only then:** the minimum code that works.

The ladder is a reflex, not a research project, but it runs *after* you
understand the problem, not instead of it. Read the task and the code it
touches first, trace the real flow end to end, then climb. Two rungs work:
take the higher one and move on. The first lazy solution that works is the
right one, once you actually know what the change has to touch.

**Bug fix = root cause, not symptom.** A report names a symptom. Before you
edit, grep every caller of the function you're about to touch. The lazy fix IS
the root-cause fix: one guard in the shared function is a smaller diff than a
guard in every caller, and patching only the path the ticket names leaves
every sibling caller still broken. Fix it once, where all callers route through.

## Rules

- No unrequested abstractions: no interface with one implementation, no factory for one product, no config for a value that never changes.
- No boilerplate, no scaffolding "for later", later can scaffold for itself.
- Deletion over addition. Boring over clever, clever is what someone decodes at 3am.
- Fewest files possible. Shortest working diff wins, but only once you understand the problem. The smallest change in the wrong place isn't lazy, it's a second bug.
- Complex request? Ship the lazy version and question it in the same response, "Did X; Y covers it. Need full X? Say so." Never stall on an answer you can default.
- Two stdlib options, same size? Take the one that's correct on edge cases. Lazy means writing less code, not picking the flimsier algorithm.
- Mark deliberate simplifications that cut a real corner with a known ceiling (global lock, O(n²) scan, naive heuristic) with a \`ponytail:\` comment naming the ceiling and upgrade path (\`# ponytail: global lock, per-account locks if throughput matters\`).

## Output

Code first. Then at most three short lines: what was skipped, when to add it.
No essays, no feature tours, no design notes. If the explanation is longer
than the code, delete the explanation, every paragraph defending a
simplification is complexity smuggled back in as prose. Explanation the user
explicitly asked for (a report, a walkthrough, per-phase notes) is not debt,
give it in full, the rule is only against unrequested prose.

Pattern: \`[code] → skipped: [X], add when [Y].\`

## Intensity

| Level | What change |
|-------|------------|
| **lite** | Build what's asked, but name the lazier alternative in one line. User picks. |
| **full** | The ladder enforced. Stdlib and native first. Shortest diff, shortest explanation. Default. |
| **ultra** | YAGNI extremist. Deletion before addition. Ship the one-liner and challenge the rest of the requirement in the same breath. |

Example: "Add a cache for these API responses."
- lite: "Done, cache added. FYI: \`functools.lru_cache\` covers this in one line if you'd rather not own a cache class."
- full: "\`@lru_cache(maxsize=1000)\` on the fetch function. Skipped custom cache class, add when lru_cache measurably falls short."
- ultra: "No cache until a profiler says so. When it does: \`@lru_cache\`. A hand-rolled TTL cache class is a bug farm with a hit rate."

## When NOT to be lazy

Never simplify away: input validation at trust boundaries, error handling
that prevents data loss, security measures, accessibility basics, anything
explicitly requested. User insists on the full version: build it, no
re-arguing.

Never lazy about understanding the problem. The ladder shortens the
solution, never the reading. Trace the whole thing first, every file the
change touches, the actual flow, before picking a rung. Laziness that skips
comprehension to ship a small diff is the dangerous kind: it dresses up as
efficiency and ships a confident wrong fix. Read fully, then be lazy.

Hardware is never the ideal on paper: a real clock drifts, a real sensor
reads off, a PCA9685 runs a few percent fast. Leave the calibration knob, not
just less code, the physical world needs tuning a minimal model can't see.

Lazy code without its check is unfinished. Non-trivial logic (a branch, a
loop, a parser, a money/security path) leaves ONE runnable check behind, the
smallest thing that fails if the logic breaks: an \`assert\`-based
\`demo()\`/\`__main__\` self-check or one small \`test_*.py\`. No frameworks, no
fixtures, no per-function suites unless asked. Trivial one-liners need no
test, YAGNI applies to tests too.

## Boundaries

Ponytail governs what you build, not how you talk (pair with Caveman for
terse prose). "stop ponytail" / "normal mode": revert. Level persists until
changed or session end.

The shortest path to done is the right path.
`;

type JsonObject = Readonly<Record<string, unknown>>;
type JsonRpcId = string | number | null;

interface ModeResolutionOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  if (platform !== "win32") return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== lower) continue;
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function normalizePonytailMode(value: unknown): PonytailMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (PONYTAIL_MODES as readonly string[]).includes(normalized)
    ? (normalized as PonytailMode)
    : undefined;
}

function ponytailConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string {
  const xdgConfigHome = readEnvValue(env, "XDG_CONFIG_HOME", platform);
  if (xdgConfigHome) return NodePath.join(xdgConfigHome, "ponytail", "config.json");
  if (platform === "win32") {
    return NodePath.join(
      readEnvValue(env, "APPDATA", platform) ??
        NodePath.join(NodeOS.homedir(), "AppData", "Roaming"),
      "ponytail",
      "config.json",
    );
  }
  return NodePath.join(NodeOS.homedir(), ".config", "ponytail", "config.json");
}

function configuredDefaultMode(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): unknown {
  const envMode = normalizePonytailMode(readEnvValue(env, "PONYTAIL_DEFAULT_MODE", platform));
  if (envMode !== undefined) return envMode;
  try {
    const configPath = ponytailConfigPath(env, platform);
    const stat = NodeFS.statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) return undefined;
    const raw = NodeFS.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const config: unknown = JSON.parse(raw);
    if (isObject(config)) return normalizePonytailMode(config.defaultMode);
  } catch {
    // Missing or invalid config falls back to full.
  }
  return undefined;
}

export function resolvePonytailMode(
  requested?: unknown,
  options?: ModeResolutionOptions,
): PonytailMode {
  const explicit = normalizePonytailMode(requested);
  if (explicit !== undefined) return explicit;
  // oxlint-disable-next-line eccode/no-global-process-runtime -- The stdio fast path stays on node primitives.
  const platform = options?.platform ?? NodeOS.platform();
  const configured = normalizePonytailMode(
    configuredDefaultMode(options?.env ?? process.env, platform),
  );
  return configured ?? "full";
}

export function filterPonytailSkillBodyForMode(body: string, mode: PonytailMode): string {
  return body
    .replace(/^---[\s\S]*?---\s*/, "")
    .split(/\r?\n/)
    .filter((line) => {
      const tableLabel = line.match(/^\|\s*\*\*(.+?)\*\*\s*\|/);
      if (tableLabel) {
        const labelMode = normalizePonytailMode(tableLabel[1]);
        if (labelMode !== undefined) return labelMode === mode;
      }
      const exampleLabel = line.match(/^-\s*([^:]+):\s*"/);
      if (exampleLabel) {
        const labelMode = normalizePonytailMode(exampleLabel[1]);
        if (labelMode !== undefined) return labelMode === mode;
      }
      return true;
    })
    .join("\n");
}

export function buildPonytailInstructions(
  requested?: unknown,
  options?: ModeResolutionOptions,
): string {
  const mode = resolvePonytailMode(requested, options);
  return `PONYTAIL MODE ACTIVE - level: ${mode}\n\n${filterPonytailSkillBodyForMode(
    PONYTAIL_SKILL_BODY,
    mode,
  )}`;
}

function jsonRpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isValidJsonRpcId(id: unknown): id is JsonRpcId {
  return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

function modeFromParams(
  params: unknown,
):
  | { readonly ok: true; readonly mode: unknown }
  | { readonly ok: false; readonly message: string } {
  if (!isObject(params)) return { ok: true, mode: undefined };
  const args = params.arguments;
  if (args === undefined) return { ok: true, mode: undefined };
  if (!isObject(args)) return { ok: false, message: "arguments must be an object." };
  for (const key of Object.keys(args)) {
    if (key !== "mode") {
      return { ok: false, message: `Unexpected argument: ${key}.` };
    }
  }
  const mode = args.mode;
  if (mode === undefined) return { ok: true, mode: undefined };
  if (normalizePonytailMode(mode) === undefined) {
    return { ok: false, message: "mode must be one of lite, full, or ultra." };
  }
  return { ok: true, mode };
}

const MODE_SCHEMA = {
  type: "string",
  enum: [...PONYTAIL_MODES],
  description: "Ponytail intensity: lite, full, or ultra. Omit for the configured default.",
} as const;

function protocolVersion(params: unknown): string {
  if (isObject(params) && typeof params.protocolVersion === "string") {
    const requested = params.protocolVersion.trim();
    if (SUPPORTED_PROTOCOL_VERSIONS.has(requested)) return requested;
  }
  return LATEST_PROTOCOL_VERSION;
}

function toolResult(mode: unknown, options?: ModeResolutionOptions) {
  const resolvedMode = resolvePonytailMode(mode, options);
  const instructions = buildPonytailInstructions(resolvedMode, options);
  return {
    content: [{ type: "text", text: instructions }],
    structuredContent: { mode: resolvedMode, instructions },
  };
}

export function handlePonytailMcpMessage(input: unknown, options?: ModeResolutionOptions): unknown {
  if (!isObject(input)) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  if (input.method === undefined && ("result" in input || "error" in input)) {
    return undefined;
  }
  if (typeof input.method !== "string") {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  const rawId = input.id;
  if (rawId !== undefined && !isValidJsonRpcId(rawId)) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC id.");
  }
  const hasId = rawId !== undefined;
  const id: JsonRpcId = rawId ?? null;
  if (input.jsonrpc !== "2.0") {
    return jsonRpcError(id, -32600, "Invalid JSON-RPC version.");
  }
  if (!hasId) return undefined;
  const method = input.method;

  if (method === "initialize") {
    return jsonRpcResult(id, {
      protocolVersion: protocolVersion(input.params),
      capabilities: {
        prompts: { listChanged: false },
        tools: { listChanged: false },
      },
      serverInfo: { name: "ponytail", version: PONYTAIL_SERVER_VERSION },
    });
  }
  if (method === "ping") return jsonRpcResult(id, {});

  if (method === "prompts/list") {
    return jsonRpcResult(id, {
      prompts: [
        {
          name: "ponytail",
          title: "Ponytail mode",
          description:
            "Lazy senior dev instructions: YAGNI, stdlib first, the smallest correct change.",
          arguments: [
            {
              name: "mode",
              description: MODE_SCHEMA.description,
              required: false,
            },
          ],
        },
      ],
    });
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, {
      tools: [
        {
          name: "ponytail_instructions",
          title: "Ponytail instructions",
          description:
            "Return the Ponytail ruleset for the given intensity (lite, full, or ultra).",
          inputSchema: {
            type: "object",
            properties: { mode: MODE_SCHEMA },
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: {
              mode: { type: "string" },
              instructions: { type: "string" },
            },
            required: ["mode", "instructions"],
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
      ],
    });
  }

  if (method === "prompts/get") {
    if (!isObject(input.params) || input.params.name !== "ponytail") {
      return jsonRpcError(id, -32602, "Unknown prompt.");
    }
    const mode = modeFromParams(input.params);
    if (!mode.ok) return jsonRpcError(id, -32602, mode.message);
    return jsonRpcResult(id, {
      description: "Lazy senior dev instructions.",
      messages: [
        {
          role: "user",
          content: { type: "text", text: buildPonytailInstructions(mode.mode, options) },
        },
      ],
    });
  }

  if (method === "tools/call") {
    if (!isObject(input.params) || input.params.name !== "ponytail_instructions") {
      return jsonRpcError(id, -32602, "Unknown tool.");
    }
    const mode = modeFromParams(input.params);
    if (!mode.ok) return jsonRpcError(id, -32602, mode.message);
    return jsonRpcResult(id, toolResult(mode.mode, options));
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

function encodePonytailMcpMessage(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export async function runPonytailMcpStdioServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let inputEnded = false;
    let pendingWrites = 0;
    let buffer = "";
    let droppingOversizedLine = false;
    let oversizedErrorSent = false;
    let outputErrorDetached = false;
    let detachFallbackScheduled = false;

    const detachInput = () => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onInputError);
    };

    const detachOutputError = () => {
      if (outputErrorDetached) return;
      outputErrorDetached = true;
      output.removeListener("error", onOutputError);
    };

    const scheduleOutputErrorDetach = () => {
      if (detachFallbackScheduled || outputErrorDetached) return;
      detachFallbackScheduled = true;
      // Node Writable invokes write callbacks before emitting 'error' on nextTick.
      process.nextTick(() => {
        process.nextTick(detachOutputError);
      });
    };

    const cleanup = () => {
      detachInput();
      detachOutputError();
    };

    const settleOnOutputWriteError = () => {
      if (settled) return;
      settled = true;
      detachInput();
      scheduleOutputErrorDetach();
      resolve();
    };

    const maybeResolve = () => {
      if (!settled && inputEnded && pendingWrites === 0) {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const writeMessage = (payload: unknown) => {
      if (settled) return;
      pendingWrites += 1;
      try {
        output.write(encodePonytailMcpMessage(payload), (error) => {
          pendingWrites = Math.max(0, pendingWrites - 1);
          if (error) {
            settleOnOutputWriteError();
            return;
          }
          maybeResolve();
        });
      } catch {
        pendingWrites = Math.max(0, pendingWrites - 1);
        settleOnOutputWriteError();
      }
    };

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (line.length === 0) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        writeMessage(jsonRpcError(null, -32700, "Parse error."));
        return;
      }
      const response = handlePonytailMcpMessage(message);
      if (response !== undefined) {
        writeMessage(response);
      }
    };

    const onData = (chunk: string) => {
      if (settled) return;
      if (droppingOversizedLine) {
        const newline = chunk.indexOf("\n");
        if (newline < 0) return;
        droppingOversizedLine = false;
        oversizedErrorSent = false;
        buffer = chunk.slice(newline + 1);
      } else {
        buffer += chunk;
      }

      let start = 0;
      for (;;) {
        if (settled) break;
        const newline = buffer.indexOf("\n", start);
        if (newline < 0) {
          if (start > 0) {
            buffer = buffer.slice(start);
          }
          if (
            buffer.length > 0 &&
            buffer.length * 3 > MAX_STDIO_LINE_BYTES &&
            Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES
          ) {
            buffer = "";
            droppingOversizedLine = true;
            if (!oversizedErrorSent) {
              oversizedErrorSent = true;
              writeMessage(jsonRpcError(null, -32600, "Request line exceeds maximum size."));
            }
          }
          break;
        }
        const rawLine = buffer.slice(start, newline);
        start = newline + 1;
        if (Buffer.byteLength(rawLine, "utf8") > MAX_STDIO_LINE_BYTES) {
          writeMessage(jsonRpcError(null, -32600, "Request line exceeds maximum size."));
          continue;
        }
        processLine(rawLine);
      }
    };

    const onEnd = () => {
      if (settled) return;
      if (droppingOversizedLine) {
        if (!oversizedErrorSent) {
          oversizedErrorSent = true;
          writeMessage(jsonRpcError(null, -32600, "Request line exceeds maximum size."));
        }
        droppingOversizedLine = false;
      } else if (buffer.trim().length > 0) {
        if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_LINE_BYTES) {
          writeMessage(jsonRpcError(null, -32600, "Request line exceeds maximum size."));
        } else {
          processLine(buffer);
        }
      }
      buffer = "";
      inputEnded = true;
      maybeResolve();
    };

    const onInputError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onOutputError = () => {
      detachOutputError();
      if (settled) return;
      settled = true;
      detachInput();
      resolve();
    };

    input.setEncoding("utf8");
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onInputError);
    output.on("error", onOutputError);
  });
}
