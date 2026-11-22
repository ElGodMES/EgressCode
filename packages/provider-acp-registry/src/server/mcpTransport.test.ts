import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { AcpRegistrySettings } from "../settings.ts";
import { dropsInjectedHttpMcpServers, prefersHttpMcpTransport } from "./mcpTransport.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const local = (commandPath: string, commandArgs: string[] = []) =>
  decodeSettings({ source: "local", commandPath, commandArgs });

describe("prefersHttpMcpTransport", () => {
  it("uses HTTP for the vendored Command Code launcher", () => {
    expect(
      prefersHttpMcpTransport(
        local("C:\\Users\\me\\.ec\\bin\\cmdcode\\node.exe", [
          "C:\\Users\\me\\.ec\\bin\\cmdcode\\node_modules\\command-code\\dist\\index.mjs",
          "acp",
        ]),
      ),
    ).toBe(true);
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\src\\command-code\\dist\\cli.mjs", "acp"]),
      ),
    ).toBe(true);
  });

  it("uses HTTP for the global Command Code executable", () => {
    expect(prefersHttpMcpTransport(local("C:\\tools\\cmdc.exe", ["acp"]))).toBe(true);
    expect(prefersHttpMcpTransport(local("/usr/local/bin/cmdc"))).toBe(true);
  });

  it("keeps the stdio bridge for a batch shim T3 refuses to launch", () => {
    expect(prefersHttpMcpTransport(local("C:\\tools\\cmdc.cmd", ["acp"]))).toBe(false);
    expect(prefersHttpMcpTransport(local("C:\\tools\\agent.bat"))).toBe(false);
  });

  it("uses HTTP for registry and launchable local agents that honor injected HTTP servers", () => {
    expect(
      prefersHttpMcpTransport(decodeSettings({ source: "registry", agentId: "claude-acp" })),
    ).toBe(true);
    expect(prefersHttpMcpTransport(decodeSettings({ source: "registry", agentId: "gemini" }))).toBe(
      true,
    );
    expect(prefersHttpMcpTransport(decodeSettings({ source: "registry", agentId: "devin" }))).toBe(
      true,
    );
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\tools\\some-other-agent\\dist\\index.mjs", "acp"]),
      ),
    ).toBe(true);
    expect(prefersHttpMcpTransport(local("C:\\tools\\claude-agent-acp.exe"))).toBe(true);
  });

  it("keeps the stdio bridge for codex-acp and pi-acp registry and local agents", () => {
    for (const agentId of ["codex-acp", "pi-acp"]) {
      const registrySettings = decodeSettings({ source: "registry", agentId });
      expect(dropsInjectedHttpMcpServers(registrySettings)).toBe(true);
      expect(prefersHttpMcpTransport(registrySettings)).toBe(false);
    }
    expect(prefersHttpMcpTransport(local("C:\\tools\\codex-acp.exe"))).toBe(false);
    expect(prefersHttpMcpTransport(local("/usr/local/bin/pi-acp"))).toBe(false);
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\tools\\node_modules\\pi-acp\\dist\\index.js"]),
      ),
    ).toBe(false);
    expect(
      prefersHttpMcpTransport(
        local("C:\\tools\\node.exe", ["C:\\tools\\codex-acp\\cli.mjs", "acp"]),
      ),
    ).toBe(false);
  });
});
