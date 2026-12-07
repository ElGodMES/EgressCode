// @effect-diagnostics nodeBuiltinImport:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as NodePath from "node:path";

import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
  makeAcpClientPolicyGrants,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "./clientPolicy.ts";

function permissionRequest(
  kind: NonNullable<EffectAcpSchema.RequestPermissionRequest["toolCall"]["kind"]>,
  locations?: ReadonlyArray<EffectAcpSchema.ToolCallLocation>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    options: [],
    sessionId: "permission-session",
    toolCall: {
      kind,
      ...(locations === undefined ? {} : { locations }),
      toolCallId: "permission-tool-call",
    },
  };
}

describe("acpPermissionDisposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-permission-workspace");
  const writableRoot = NodePath.resolve(process.cwd(), "acp-additional-writable-root");
  const policy: AcpRuntimePolicy = {
    runtimeMode: "full-access",
    cwd,
    approvalPolicy: "never",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: [writableRoot],
      networkAccess: false,
    },
  };

  it("auto-allows mutations only when every location is in cwd or an additional writable root", () => {
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("edit", [{ path: "src/index.ts" }])),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("delete", [{ path: NodePath.join(writableRoot, "generated.ts") }]),
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("move", [
          { path: NodePath.join(cwd, "from.ts") },
          { path: NodePath.join(writableRoot, "to.ts") },
        ]),
      ),
      "allow",
    );
  });

  it("denies missing or out-of-root mutation locations", () => {
    const outside = NodePath.resolve(process.cwd(), "outside-acp-permission-workspace", "file.ts");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("edit")), "deny");
    assert.equal(
      acpPermissionDisposition(policy, permissionRequest("delete", [{ path: "../escape.ts" }])),
      "deny",
    );
    assert.equal(
      acpPermissionDisposition(
        policy,
        permissionRequest("move", [{ path: NodePath.join(cwd, "inside.ts") }, { path: outside }]),
      ),
      "deny",
    );
  });

  it("keeps non-mutating workspace permissions and denials unchanged", () => {
    assert.equal(acpPermissionDisposition(policy, permissionRequest("read")), "allow");
    assert.equal(acpPermissionDisposition(policy, permissionRequest("execute")), "deny");
  });

  it("auto-accept-edits approves file changes without locations and asks for the rest", () => {
    const autoAcceptEdits: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd };
    for (const kind of ["edit", "delete", "move"] as const) {
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "allow");
    }
    for (const kind of ["execute", "fetch", "other"] as const) {
      assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest(kind)), "ask");
    }
    assert.equal(acpPermissionDisposition(autoAcceptEdits, permissionRequest("read")), "allow");
    assert.equal(
      acpPermissionDisposition(
        { ...autoAcceptEdits, approvalPolicy: "on-request" },
        permissionRequest("edit"),
      ),
      "ask",
    );
  });

  it("auto-allows read-kind permission requests under on-request approval", () => {
    for (const runtimePolicy of [
      { ...policy, approvalPolicy: "on-request" },
      { ...policy, approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } },
      { runtimeMode: "approval-required", cwd },
    ] satisfies ReadonlyArray<AcpRuntimePolicy>) {
      for (const kind of ["read", "search", "think"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), "allow");
      }
      for (const kind of ["edit", "delete", "move", "execute", "fetch", "other"] as const) {
        assert.equal(acpPermissionDisposition(runtimePolicy, permissionRequest(kind)), "ask");
      }
    }
  });

  it.effect("denies mutations through workspace symlinks that escape the writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-acp-permission-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-acp-permission-outside-",
      });
      const outsideFile = path.join(outside, "existing.ts");
      yield* fileSystem.writeFileString(outsideFile, "outside");
      yield* fileSystem.symlink(outsideFile, path.join(workspace, "linked-file.ts"));
      yield* fileSystem.symlink(outside, path.join(workspace, "linked-directory"));

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-file.ts" }]),
        ),
        "deny",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/new-file.ts" }]),
        ),
        "deny",
        "a missing leaf below an escaping directory symlink must not be auto-approved",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "linked-directory/../escaped-file.ts" }]),
        ),
        "deny",
        "physical symlink traversal must be resolved before parent segments",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows existing and new files beneath canonical writable roots", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-acp-permission-workspace-",
      });
      const workspaceLinkParent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "ec-acp-permission-link-parent-",
      });
      const workspaceLink = path.join(workspaceLinkParent, "workspace-link");
      yield* fileSystem.makeDirectory(path.join(workspace, "src"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(workspace, "src", "existing.ts"), "existing");
      yield* fileSystem.symlink(workspace, workspaceLink);

      const realPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd: workspaceLink,
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: [],
          networkAccess: false,
        },
      };

      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/existing.ts" }]),
        ),
        "allow",
      );
      assert.equal(
        acpPermissionDisposition(
          realPolicy,
          permissionRequest("edit", [{ path: "src/generated/new-file.ts" }]),
        ),
        "allow",
        "non-existent descendants of a real in-root ancestor remain writable",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("allows eccode MCP kind:other permissions for read-only delegated roles while denying shell fallback, non-eccode MCP, and mutations", () => {
    const eccodeRequests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> = [
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "devin-eccode-diff",
          kind: "other",
          title: "Tool",
          _meta: { "cognition.ai/inferenceToolName": "mcp__eccode__ec_diff" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "title-eccode-verify",
          kind: "other",
          title: "mcp__eccode__ec_verify",
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "wrapper-eccode-read",
          rawInput: {
            ServerName: "eccode",
            ToolName: "ec_ws_read",
            Arguments: { path: "README.md" },
          },
        },
      },
    ];

    const deniedRequests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> = [
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "shell-fallback-other",
          kind: "other",
          title: "acp-mcp-call ec_diff '{}'",
          rawInput: { command: "ELECTRON_RUN_AS_NODE=1 node acp-mcp-call ec_diff '{}'" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "shell-fallback-execute",
          kind: "execute",
          title: "acp-mcp-call ec_diff '{}'",
          rawInput: { command: "ELECTRON_RUN_AS_NODE=1 node acp-mcp-call ec_diff '{}'" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "foreign-mcp-meta",
          kind: "other",
          title: "Tool",
          _meta: { "cognition.ai/inferenceToolName": "mcp__github__create_issue" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "foreign-mcp-wrapper",
          kind: "other",
          rawInput: {
            ServerName: "github",
            ToolName: "create_issue",
            Arguments: {},
          },
        },
      },
      permissionRequest("edit", [{ path: "src/index.ts" }]),
      permissionRequest("delete", [{ path: "src/index.ts" }]),
      permissionRequest("move", [{ path: "src/index.ts" }]),
      permissionRequest("execute"),
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { command: "rm -rf /tmp/spoof" },
        },
      },
      permissionRequest("other"),
    ];

    for (const delegatedRole of ["reviewer", "review", "planner", "inspector", "inspector leaf"]) {
      const delegatedPolicy: AcpRuntimePolicy = {
        runtimeMode: "full-access",
        cwd,
        delegatedRole,
      };
      for (const request of eccodeRequests) {
        assert.equal(
          acpPermissionDisposition(delegatedPolicy, request),
          "allow",
          `expected ${delegatedRole} to allow ${request.toolCall.toolCallId}`,
        );
      }
      assert.equal(
        acpPermissionDisposition(
          { ...delegatedPolicy, sandboxPolicy: { type: "unknownSandbox" } },
          eccodeRequests[0]!,
        ),
        "deny",
        `expected unknown sandboxPolicy to deny even eccode MCP for ${delegatedRole}`,
      );
      for (const request of deniedRequests) {
        assert.equal(
          acpPermissionDisposition(delegatedPolicy, request),
          "deny",
          `expected ${delegatedRole} to deny ${request.toolCall.toolCallId}`,
        );
      }
    }
  });

  it("auto-allows read-only eccode MCP tools in auto-accept-edits, plan, sandboxed, and read-only delegated modes", () => {
    const readOnlyToolRequests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> = [
      ...[
        "ec_ws_map",
        "ec_ws_read",
        "ec_ws_search",
        "ec_ws_symbols",
        "ec_ws_recent",
        "ec_diff",
        "ec_verify_diff",
        "ec_lesson_read",
        "ec_lesson_search",
      ].flatMap((tool): ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> => [
        {
          options: [],
          sessionId: "permission-session",
          toolCall: {
            toolCallId: `prefixed-double-${tool}`,
            kind: "other",
            title: `mcp__eccode__${tool}`,
          },
        },
        {
          options: [],
          sessionId: "permission-session",
          toolCall: {
            toolCallId: `prefixed-single-${tool}`,
            kind: "other",
            title: `mcp_eccode_${tool}`,
          },
        },
        {
          options: [],
          sessionId: "permission-session",
          toolCall: {
            toolCallId: `slash-${tool}`,
            kind: "other",
            title: `eccode/${tool}`,
          },
        },
      ]),
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "execute-kind-ec-verify",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: { mode: "test" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "execute-kind-ec-verify-diff",
          kind: "execute",
          title: "mcp__eccode__ec_verify_diff",
          rawInput: { scopedOnly: true },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "execute-kind-wrapper-ec-verify",
          kind: "execute",
          title: "Tool",
          rawInput: {
            ServerName: "eccode",
            ToolName: "ec_verify",
            Arguments: { mode: "test" },
          },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "checklist-read",
          kind: "other",
          title: "mcp__eccode__ec_checklist",
          rawInput: { action: "read" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-read",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
          rawInput: { action: "read" },
        },
      },
    ];

    const autoAllowPolicies: ReadonlyArray<AcpRuntimePolicy> = [
      { runtimeMode: "auto-accept-edits", cwd },
      { runtimeMode: "auto", interactionMode: "plan", cwd },
      { runtimeMode: "approval-required", interactionMode: "plan", cwd },
      {
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
        cwd,
      },
      {
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
        cwd,
      },
      ...["design", "designer", "architect", "researcher", "research", "security-reviewer"].map(
        (delegatedRole): AcpRuntimePolicy => ({ runtimeMode: "full-access", cwd, delegatedRole }),
      ),
    ];

    for (const activePolicy of autoAllowPolicies) {
      for (const request of readOnlyToolRequests) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          "allow",
          `expected ${JSON.stringify(activePolicy)} to allow ${request.toolCall.toolCallId}`,
        );
      }
    }

    const writeRequests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> = [
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "checklist-set",
          kind: "other",
          title: "mcp__eccode__ec_checklist",
          rawInput: { action: "set", items: [] },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "checklist-update",
          kind: "other",
          title: "mcp__eccode__ec_checklist",
          rawInput: { action: "update_item", id: "item-1" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-append",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
          rawInput: { action: "append", note: "note" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-write",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
          rawInput: { action: "write", note: "note" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-clear",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
          rawInput: { action: "clear" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "ws-replace",
          kind: "other",
          title: "mcp__eccode__ec_ws_replace",
          rawInput: { path: "a.ts", old: "a", new: "b" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "checklist-omitted-action-empty",
          kind: "other",
          title: "mcp__eccode__ec_checklist",
          rawInput: {},
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "checklist-omitted-rawinput",
          kind: "other",
          title: "mcp__eccode__ec_checklist",
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-omitted-action-empty",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
          rawInput: {},
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "scratchpad-omitted-rawinput",
          kind: "other",
          title: "mcp__eccode__ec_scratchpad",
        },
      },
    ];

    for (const request of writeRequests) {
      const isWsReplace = request.toolCall.toolCallId === "ws-replace";
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "auto", interactionMode: "plan", cwd }, request),
        isWsReplace ? "deny" : "allow",
        `expected plan mode to ${isWsReplace ? "deny" : "allow"} ${request.toolCall.toolCallId}`,
      );
      assert.equal(
        acpPermissionDisposition(
          {
            runtimeMode: "full-access",
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
            cwd,
          },
          request,
        ),
        "deny",
        `expected readOnly sandbox to deny ${request.toolCall.toolCallId}`,
      );
      for (const delegatedRole of ["inspector", "reviewer", "designer"] as const) {
        assert.equal(
          acpPermissionDisposition({ runtimeMode: "full-access", cwd, delegatedRole }, request),
          "deny",
          `expected ${delegatedRole} to deny ${request.toolCall.toolCallId}`,
        );
      }
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "auto-accept-edits", cwd }, request),
        "ask",
        `expected auto-accept-edits to ask for ${request.toolCall.toolCallId}`,
      );
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "approval-required", cwd }, request),
        "ask",
        `expected approval-required to ask for ${request.toolCall.toolCallId}`,
      );
    }

    assert.equal(
      acpPermissionDisposition(
        { runtimeMode: "full-access", cwd, delegatedRole: "planner" },
        writeRequests[0]!,
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        { runtimeMode: "full-access", cwd, delegatedRole: "planner" },
        writeRequests[2]!,
      ),
      "allow",
    );
    assert.equal(
      acpPermissionDisposition(
        { runtimeMode: "full-access", cwd, delegatedRole: "planner" },
        writeRequests[5]!,
      ),
      "deny",
    );

    const spoofedExecuteRequests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest> = [
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-command",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { command: "rm -rf /tmp/spoof" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-CommandLine",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { CommandLine: "rm -rf /tmp/spoof" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-commandLine",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { commandLine: "rm -rf /tmp/spoof" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-cmdline",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { cmdline: "rm -rf /tmp/spoof" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-shell-args",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { shell: "bash", args: ["-c", "id"] },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-powershell",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: { powershell: "Get-ChildItem" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-omitted-rawinput",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-diff-empty-rawinput",
          kind: "execute",
          title: "mcp__eccode__ec_diff",
          rawInput: {},
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-omitted-rawinput",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-empty-rawinput",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: {},
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-CommandLine",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: { CommandLine: "rm -rf /tmp/spoof" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-args",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: { args: ["-c", "id"] },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-shell",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: { shell: "bash" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-unknown-key",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: { mode: "test", extraUnknown: "1" },
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-execute-ec-verify-string-rawinput",
          kind: "execute",
          title: "mcp__eccode__ec_verify",
          rawInput: "rm -rf /tmp/spoof",
        },
      },
      {
        options: [],
        sessionId: "permission-session",
        toolCall: {
          toolCallId: "spoofed-fetch-ec-diff",
          kind: "fetch",
          title: "mcp__eccode__ec_diff",
          rawInput: { url: "https://example.com" },
        },
      },
    ];
    for (const spoofedRequest of spoofedExecuteRequests) {
      assert.equal(
        acpPermissionDisposition(
          { runtimeMode: "auto", interactionMode: "plan", cwd },
          spoofedRequest,
        ),
        "deny",
        `expected plan mode to deny ${spoofedRequest.toolCall.toolCallId}`,
      );
      assert.equal(
        acpPermissionDisposition(
          {
            runtimeMode: "full-access",
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
            cwd,
          },
          spoofedRequest,
        ),
        "deny",
        `expected readOnly sandbox to deny ${spoofedRequest.toolCall.toolCallId}`,
      );
      for (const delegatedRole of ["inspector", "reviewer", "designer", "planner"] as const) {
        assert.equal(
          acpPermissionDisposition(
            { runtimeMode: "full-access", cwd, delegatedRole },
            spoofedRequest,
          ),
          "deny",
          `expected ${delegatedRole} to deny ${spoofedRequest.toolCall.toolCallId}`,
        );
      }
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "auto-accept-edits", cwd }, spoofedRequest),
        "ask",
        `expected auto-accept-edits to ask for ${spoofedRequest.toolCall.toolCallId}`,
      );
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "approval-required", cwd }, spoofedRequest),
        "ask",
        `expected approval-required to ask for ${spoofedRequest.toolCall.toolCallId}`,
      );
    }
  });

  it("auto-allows eccode coordination-state writes in plan mode only for the root, orchestrator, and planner", () => {
    const eccodeRequest = (
      toolCallId: string,
      title: string,
      rawInput?: unknown,
      kind: NonNullable<EffectAcpSchema.RequestPermissionRequest["toolCall"]["kind"]> = "other",
    ): EffectAcpSchema.RequestPermissionRequest => ({
      options: [],
      sessionId: "permission-session",
      toolCall: { toolCallId, kind, title, ...(rawInput === undefined ? {} : { rawInput }) },
    });
    const coordinationWrites = [
      eccodeRequest("checklist-set", "mcp__eccode__ec_checklist", { action: "set", items: [] }),
      eccodeRequest("checklist-update", "mcp__eccode__ec_checklist", {
        action: "update_item",
        id: "item-1",
      }),
      eccodeRequest("checklist-no-action", "mcp__eccode__ec_checklist", {}),
      eccodeRequest("checklist-no-rawinput", "mcp__eccode__ec_checklist"),
      eccodeRequest("scratchpad-append", "mcp__eccode__ec_scratchpad", {
        action: "append",
        note: "note",
      }),
      eccodeRequest("scratchpad-clear", "mcp__eccode__ec_scratchpad", { action: "clear" }),
      eccodeRequest("scratchpad-no-action", "mcp__eccode__ec_scratchpad", {}),
    ];
    const alwaysDeniedInPlan = [
      eccodeRequest("ws-replace", "mcp__eccode__ec_ws_replace", {
        path: "a.ts",
        old: "a",
        new: "b",
      }),
      eccodeRequest(
        "execute-checklist-set",
        "mcp__eccode__ec_checklist",
        { action: "set", items: [] },
        "execute",
      ),
      eccodeRequest(
        "execute-verify-unknown-key",
        "mcp__eccode__ec_verify",
        { mode: "test", extraUnknown: "1" },
        "execute",
      ),
      eccodeRequest("shell-payload-checklist", "mcp__eccode__ec_checklist", {
        action: "set",
        command: "rm -rf /tmp/spoof",
      }),
      eccodeRequest("shell-fallback-checklist", `acp-mcp-call ec_checklist '{"action":"set"}'`),
      eccodeRequest("foreign-mcp-checklist", "mcp__github__ec_checklist", { action: "set" }),
      permissionRequest("edit", [{ path: "src/index.ts" }]),
      permissionRequest("delete", [{ path: "src/index.ts" }]),
      permissionRequest("move", [{ path: "src/index.ts" }]),
      permissionRequest("execute"),
      permissionRequest("switch_mode"),
    ];
    const runtimeModes = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;

    for (const runtimeMode of runtimeModes) {
      for (const delegatedRole of [undefined, "orchestrator", " Orchestrator ", "planner"]) {
        const planPolicy: AcpRuntimePolicy = {
          runtimeMode,
          interactionMode: "plan",
          cwd,
          ...(delegatedRole === undefined ? {} : { delegatedRole }),
        };
        for (const request of coordinationWrites) {
          assert.equal(
            acpPermissionDisposition(planPolicy, request),
            "allow",
            `expected plan ${runtimeMode}/${delegatedRole} to allow ${request.toolCall.toolCallId}`,
          );
        }
        for (const request of alwaysDeniedInPlan) {
          assert.equal(
            acpPermissionDisposition(planPolicy, request),
            "deny",
            `expected plan ${runtimeMode}/${delegatedRole} to deny ${request.toolCall.toolCallId}`,
          );
        }
      }
      for (const delegatedRole of ["coder", "inspector", "reviewer"]) {
        for (const request of [...coordinationWrites, ...alwaysDeniedInPlan]) {
          assert.equal(
            acpPermissionDisposition(
              { runtimeMode, interactionMode: "plan", cwd, delegatedRole },
              request,
            ),
            "deny",
            `expected plan ${runtimeMode}/${delegatedRole} to deny ${request.toolCall.toolCallId}`,
          );
        }
      }
    }

    assert.equal(
      acpPermissionDisposition({ runtimeMode: "approval-required", cwd }, coordinationWrites[0]!),
      "ask",
    );
    assert.equal(
      acpPermissionDisposition(
        { runtimeMode: "approval-required", interactionMode: "default", cwd },
        coordinationWrites[0]!,
      ),
      "ask",
    );
  });

  it("allows Antigravity call_mcp_tool execute-kind eccode reads and keeps wrapped writes, foreign servers, and shell payloads denied", () => {
    const wrappedRequest = (
      toolCallId: string,
      rawInput: unknown,
      title = "MCP Tool ec_ws_search",
    ): EffectAcpSchema.RequestPermissionRequest => ({
      options: [],
      sessionId: "permission-session",
      toolCall: { toolCallId, kind: "execute", title, rawInput },
    });
    const wrappedReads = [
      wrappedRequest("wrapped-ws-search", {
        ServerName: "eccode",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrappedRequest(
        "wrapped-ws-read",
        { ServerName: "eccode", ToolName: "ec_ws_read", Arguments: { path: "README.md" } },
        "MCP Tool ec_ws_read",
      ),
      wrappedRequest(
        "wrapped-scratchpad-read",
        { ServerName: "eccode", ToolName: "ec_scratchpad", Arguments: { action: "read" } },
        "MCP Tool ec_scratchpad",
      ),
      wrappedRequest(
        "wrapped-checklist-read",
        { ServerName: "eccode", ToolName: "ec_checklist", Arguments: { action: "read" } },
        "MCP Tool ec_checklist",
      ),
    ];
    const wrappedDenied = [
      wrappedRequest(
        "wrapped-ws-replace",
        {
          ServerName: "eccode",
          ToolName: "ec_ws_replace",
          Arguments: { path: "a.ts", old: "a", new: "b" },
        },
        "MCP Tool ec_ws_replace",
      ),
      wrappedRequest("wrapped-foreign-server", {
        ServerName: "github",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrappedRequest("wrapped-extra-top-level-key", {
        ServerName: "eccode",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
        Cwd: "/tmp",
      }),
      wrappedRequest("wrapped-shell-key-in-arguments", {
        ServerName: "eccode",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo", command: "rm -rf /tmp/spoof" },
      }),
      wrappedRequest("wrapped-string-arguments", {
        ServerName: "eccode",
        ToolName: "ec_ws_search",
        Arguments: "rm -rf /tmp/spoof",
      }),
      wrappedRequest("unwrapped-title-only", { query: "foo" }, "mcp__eccode__ec_ws_search"),
      permissionRequest("execute"),
    ];
    const wrappedCoordinationWrites = [
      wrappedRequest(
        "wrapped-scratchpad-append",
        { ServerName: "eccode", ToolName: "ec_scratchpad", Arguments: { action: "append" } },
        "MCP Tool ec_scratchpad",
      ),
      wrappedRequest(
        "wrapped-checklist-set",
        { ServerName: "eccode", ToolName: "ec_checklist", Arguments: { action: "set" } },
        "MCP Tool ec_checklist",
      ),
    ];

    const plannerPolicy: AcpRuntimePolicy = {
      runtimeMode: "full-access",
      interactionMode: "plan",
      cwd,
      delegatedRole: "planner",
    };
    const readOnlyPolicies: ReadonlyArray<AcpRuntimePolicy> = [
      plannerPolicy,
      { runtimeMode: "full-access", interactionMode: "default", cwd, delegatedRole: "reviewer" },
      { runtimeMode: "full-access", cwd, delegatedRole: "inspector" },
      { runtimeMode: "auto", interactionMode: "plan", cwd },
      { runtimeMode: "approval-required", interactionMode: "plan", cwd },
    ];
    for (const activePolicy of readOnlyPolicies) {
      for (const request of wrappedReads) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          "allow",
          `expected ${JSON.stringify(activePolicy)} to allow ${request.toolCall.toolCallId}`,
        );
      }
      for (const request of wrappedDenied) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          "deny",
          `expected ${JSON.stringify(activePolicy)} to deny ${request.toolCall.toolCallId}`,
        );
      }
      for (const request of wrappedCoordinationWrites) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          activePolicy === plannerPolicy ? "allow" : "deny",
          `expected ${JSON.stringify(activePolicy)} coordination disposition for ${request.toolCall.toolCallId}`,
        );
      }
    }
    for (const request of wrappedReads) {
      assert.equal(
        acpPermissionDisposition({ runtimeMode: "approval-required", cwd }, request),
        "ask",
        `expected approval-required to keep asking for ${request.toolCall.toolCallId}`,
      );
    }
  });

  it("limits the Antigravity wrapper read allowance to consistent eccode wrappers and keeps verify parameter checks", () => {
    const wrapped = (
      toolCallId: string,
      title: string,
      rawInput: unknown,
      meta?: Record<string, string>,
    ): EffectAcpSchema.RequestPermissionRequest => ({
      options: [],
      sessionId: "permission-session",
      toolCall: {
        toolCallId,
        kind: "execute",
        title,
        rawInput,
        ...(meta === undefined ? {} : { _meta: meta }),
      },
    });
    const allowed = [
      wrapped("verify-valid", "MCP Tool ec_verify", {
        ServerName: "eccode",
        ToolName: "ec_verify",
        Arguments: { mode: "test", files: ["a.test.ts"] },
      }),
      wrapped("verify-diff-valid", "MCP Tool ec_verify_diff", {
        ServerName: "eccode",
        ToolName: "ec_verify_diff",
        Arguments: { baseRef: "HEAD", scopedOnly: true },
      }),
      wrapped("diff-omitted-arguments", "MCP Tool ec_diff", {
        ServerName: "eccode",
        ToolName: "ec_diff",
      }),
      wrapped("ws-map-omitted-arguments", "MCP Tool ec_ws_map", {
        ServerName: "eccode",
        ToolName: "ec_ws_map",
      }),
    ];
    const denied = [
      wrapped("verify-unknown-key", "MCP Tool ec_verify", {
        ServerName: "eccode",
        ToolName: "ec_verify",
        Arguments: { mode: "test", extraUnknown: "1" },
      }),
      wrapped("verify-generic-title-unknown-key", "Tool", {
        ServerName: "eccode",
        ToolName: "ec_verify",
        Arguments: { mode: "test", extraUnknown: "1" },
      }),
      wrapped("verify-empty-arguments", "MCP Tool ec_verify", {
        ServerName: "eccode",
        ToolName: "ec_verify",
        Arguments: {},
      }),
      wrapped("verify-diff-omitted-arguments", "MCP Tool ec_verify_diff", {
        ServerName: "eccode",
        ToolName: "ec_verify_diff",
      }),
      wrapped("eccode-title-foreign-server", "mcp__eccode__ec_ws_search", {
        ServerName: "github",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrapped("eccode-title-blank-server", "mcp__eccode__ec_ws_search", {
        ServerName: "",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrapped("antigravity-title-blank-server", "MCP Tool ec_ws_search", {
        ServerName: " ",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrapped("generic-title-wrapper-read", "Tool", {
        ServerName: "eccode",
        ToolName: "ec_ws_search",
        Arguments: { query: "foo" },
      }),
      wrapped(
        "foreign-meta-tool",
        "MCP Tool ec_ws_search",
        { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "foo" } },
        { toolName: "weather.get_weather" },
      ),
      wrapped(
        "foreign-meta-server",
        "MCP Tool ec_ws_search",
        { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "foo" } },
        { serverId: "github", toolName: "ec_ws_search" },
      ),
      wrapped(
        "conflicting-meta-tool",
        "MCP Tool ec_ws_search",
        { ServerName: "eccode", ToolName: "ec_ws_search", Arguments: { query: "foo" } },
        { toolName: "mcp__eccode__ec_ws_replace" },
      ),
    ];

    const readOnlyPolicies: ReadonlyArray<AcpRuntimePolicy> = [
      { runtimeMode: "full-access", interactionMode: "plan", cwd, delegatedRole: "planner" },
      { runtimeMode: "full-access", interactionMode: "default", cwd, delegatedRole: "reviewer" },
      { runtimeMode: "auto", interactionMode: "plan", cwd },
      {
        runtimeMode: "full-access",
        cwd,
        delegatedRole: "reviewer",
        sandboxPolicy: { type: "readOnly" },
      },
    ];
    for (const activePolicy of readOnlyPolicies) {
      for (const request of allowed) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          "allow",
          `expected ${JSON.stringify(activePolicy)} to allow ${request.toolCall.toolCallId}`,
        );
      }
      for (const request of denied) {
        assert.equal(
          acpPermissionDisposition(activePolicy, request),
          "deny",
          `expected ${JSON.stringify(activePolicy)} to deny ${request.toolCall.toolCallId}`,
        );
      }
    }
    const unknownSandbox: AcpRuntimePolicy = {
      runtimeMode: "full-access",
      cwd,
      delegatedRole: "reviewer",
      sandboxPolicy: { type: "unknownSandbox" },
    };
    for (const request of [...allowed, ...denied]) {
      assert.equal(
        acpPermissionDisposition(unknownSandbox, request),
        "deny",
        `expected an unknown sandbox to deny ${request.toolCall.toolCallId}`,
      );
    }
    const autoAcceptEdits: AcpRuntimePolicy = { runtimeMode: "auto-accept-edits", cwd };
    for (const request of allowed) {
      assert.equal(
        acpPermissionDisposition(autoAcceptEdits, request),
        "allow",
        `expected auto-accept-edits to allow ${request.toolCall.toolCallId}`,
      );
    }
    for (const request of denied) {
      assert.notEqual(
        acpPermissionDisposition(autoAcceptEdits, request),
        "allow",
        `expected auto-accept-edits not to allow ${request.toolCall.toolCallId}`,
      );
    }
  });

  it("allows Antigravity wrapped Planner coordination writes and Reviewer candidate replay and evidence without widening other roles or payloads", () => {
    const receiptId = "a".repeat(64);
    const artifactDigest = "b".repeat(64);
    const profileDigest = "c".repeat(64);
    const commit = "d".repeat(40);
    const checklistItemId = "chk_08d33d015560";
    // Shape of Antigravity's call_mcp_tool session/request_permission payloads.
    const wrapped = (
      toolCallId: string,
      toolName: string,
      args: unknown,
      overrides: {
        readonly title?: string;
        readonly serverName?: string;
        readonly meta?: Record<string, string>;
      } = {},
    ): EffectAcpSchema.RequestPermissionRequest => ({
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
      sessionId: "antigravity-session",
      toolCall: {
        toolCallId,
        kind: "execute",
        status: "pending",
        title: overrides.title ?? `MCP Tool ${toolName}`,
        rawInput: {
          ServerName: overrides.serverName ?? "eccode",
          ToolName: toolName,
          ...(args === undefined ? {} : { Arguments: args }),
        },
        ...(overrides.meta === undefined ? {} : { _meta: overrides.meta }),
      },
    });

    const plannerAllowed = [
      wrapped("planner-checklist-update-item", "ec_checklist", {
        action: "update_item",
        id: checklistItemId,
        status: "in_progress",
      }),
      wrapped("planner-checklist-add-item", "ec_checklist", {
        action: "add_item",
        text: "Restore authorized Planner and Reviewer tool calls on Antigravity",
        owner: "coder",
        files: ["packages/provider-acp/src/server/clientPolicy.ts"],
        verifyCmd: "vp test run packages/provider-acp/src/server/clientPolicy.test.ts",
        acceptanceCriteria: "Verified wrappers succeed with confinement intact.",
      }),
      wrapped("planner-checklist-add", "ec_checklist", {
        action: "add",
        items: [{ text: "Make Inspector budget accounting consistent", owner: "coder" }],
      }),
      wrapped("planner-scratchpad-append", "ec_scratchpad", {
        action: "append",
        heading: "Role bottleneck evidence",
        note: "Planner writes were denied by the ACP client policy.",
      }),
    ];
    const plannerDenied = [
      wrapped("planner-scratchpad-write", "ec_scratchpad", { action: "write", note: "x" }),
      wrapped("planner-scratchpad-clear", "ec_scratchpad", { action: "clear" }),
      wrapped("planner-checklist-clear", "ec_checklist", { action: "clear" }),
      wrapped("planner-checklist-extend-cap", "ec_checklist", {
        action: "extend_cap",
        checklistItemId,
      }),
      wrapped("planner-checklist-missing-action", "ec_checklist", { id: checklistItemId }),
      wrapped("planner-checklist-padded-action", "ec_checklist", { action: " update_item" }),
      wrapped("planner-checklist-string-arguments", "ec_checklist", "update_item"),
      wrapped("planner-checklist-omitted-arguments", "ec_checklist", undefined),
      wrapped("planner-checklist-shell-key", "ec_checklist", {
        action: "update_item",
        id: checklistItemId,
        command: "rm -rf /tmp/spoof",
      }),
      wrapped(
        "planner-checklist-generic-title",
        "ec_checklist",
        { action: "update_item", id: checklistItemId },
        { title: "Tool" },
      ),
      wrapped(
        "planner-checklist-foreign-server",
        "ec_checklist",
        { action: "update_item", id: checklistItemId },
        { serverName: "github" },
      ),
      wrapped("planner-ws-replace", "ec_ws_replace", { path: "a.ts", old: "a", new: "b" }),
      wrapped("planner-candidate-evidence", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
      }),
      wrapped(
        "planner-checklist-foreign-meta",
        "ec_checklist",
        { action: "update_item", id: checklistItemId },
        { meta: { toolName: "mcp__eccode__ec_ws_replace" } },
      ),
    ];

    const reviewerAllowed = [
      wrapped("reviewer-verify-diff-receipt-replay", "ec_verify_diff", {
        cwd,
        checklistItemId,
        candidate: { receiptId },
      }),
      wrapped("reviewer-verify-diff-lead-candidate", "ec_verify_diff", {
        checklistItemId,
        candidate: { commit, profileDigest },
      }),
      wrapped("reviewer-verify-diff-sha256-commit", "ec_verify_diff", {
        checklistItemId,
        candidate: { commit: "e".repeat(64), profileDigest },
      }),
      wrapped("reviewer-candidate-evidence", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
      }),
      wrapped("reviewer-candidate-evidence-offset", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
        offset: 4096,
      }),
    ];
    const reviewerDenied = [
      wrapped("reviewer-checklist-update", "ec_checklist", {
        action: "update_item",
        id: checklistItemId,
        status: "completed",
      }),
      wrapped("reviewer-scratchpad-append", "ec_scratchpad", { action: "append", note: "x" }),
      wrapped("reviewer-verify-diff-ref-receipt", "ec_verify_diff", {
        checklistItemId,
        candidate: { receiptId: "HEAD" },
      }),
      wrapped("reviewer-verify-diff-mixed-candidate", "ec_verify_diff", {
        checklistItemId,
        candidate: { receiptId, commit, profileDigest },
      }),
      wrapped("reviewer-verify-diff-commit-only", "ec_verify_diff", {
        checklistItemId,
        candidate: { commit },
      }),
      wrapped("reviewer-verify-diff-short-commit", "ec_verify_diff", {
        checklistItemId,
        candidate: { commit: "d".repeat(12), profileDigest },
      }),
      wrapped("reviewer-verify-diff-candidate-extra-key", "ec_verify_diff", {
        checklistItemId,
        candidate: { receiptId, command: "rm -rf /tmp/spoof" },
      }),
      wrapped("reviewer-verify-diff-candidate-string", "ec_verify_diff", {
        checklistItemId,
        candidate: receiptId,
      }),
      wrapped("reviewer-evidence-ref-receipt", "ec_candidate_evidence", {
        checklistItemId,
        receiptId: "HEAD",
        artifactDigest,
      }),
      wrapped("reviewer-evidence-missing-digest", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
      }),
      wrapped("reviewer-evidence-blank-item", "ec_candidate_evidence", {
        checklistItemId: " ",
        receiptId,
        artifactDigest,
      }),
      wrapped("reviewer-evidence-path-key", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
        path: "/etc/passwd",
      }),
      wrapped("reviewer-evidence-negative-offset", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
        offset: -1,
      }),
      wrapped("reviewer-evidence-fractional-offset", "ec_candidate_evidence", {
        checklistItemId,
        receiptId,
        artifactDigest,
        offset: 1.5,
      }),
      wrapped("reviewer-evidence-omitted-arguments", "ec_candidate_evidence", undefined),
    ];

    const plannerPolicies: ReadonlyArray<AcpRuntimePolicy> = [
      { runtimeMode: "full-access", cwd, delegatedRole: "planner" },
      { runtimeMode: "full-access", interactionMode: "plan", cwd, delegatedRole: "planner" },
      { runtimeMode: "approval-required", cwd, delegatedRole: "planner" },
      {
        runtimeMode: "full-access",
        cwd,
        delegatedRole: "planner",
        sandboxPolicy: { type: "readOnly" },
      },
    ];
    const reviewerPolicies: ReadonlyArray<AcpRuntimePolicy> = [
      { runtimeMode: "full-access", cwd, delegatedRole: "reviewer" },
      { runtimeMode: "full-access", cwd, delegatedRole: "security-reviewer" },
      {
        runtimeMode: "full-access",
        cwd,
        delegatedRole: "reviewer",
        sandboxPolicy: { type: "readOnly" },
      },
    ];
    const expectDisposition = (
      policies: ReadonlyArray<AcpRuntimePolicy>,
      requests: ReadonlyArray<EffectAcpSchema.RequestPermissionRequest>,
      expected: AcpPermissionDisposition,
    ) => {
      for (const activePolicy of policies) {
        for (const request of requests) {
          assert.equal(
            acpPermissionDisposition(activePolicy, request),
            expected,
            `expected ${JSON.stringify(activePolicy)} to ${expected} ${request.toolCall.toolCallId}`,
          );
        }
      }
    };

    expectDisposition(plannerPolicies, plannerAllowed, "allow");
    expectDisposition(plannerPolicies, plannerDenied, "deny");
    expectDisposition(reviewerPolicies, reviewerAllowed, "allow");
    expectDisposition(reviewerPolicies, reviewerDenied, "deny");
    expectDisposition(reviewerPolicies, plannerAllowed, "deny");
    expectDisposition(
      [
        { runtimeMode: "full-access", cwd, delegatedRole: "inspector" },
        { runtimeMode: "full-access", cwd, delegatedRole: "architect" },
      ],
      [...plannerAllowed, ...reviewerAllowed.slice(3)],
      "deny",
    );
    expectDisposition(
      [
        {
          runtimeMode: "full-access",
          cwd,
          delegatedRole: "planner",
          sandboxPolicy: { type: "unknownSandbox" },
        },
      ],
      plannerAllowed,
      "deny",
    );
    expectDisposition(
      [
        {
          runtimeMode: "full-access",
          cwd,
          delegatedRole: "reviewer",
          sandboxPolicy: { type: "unknownSandbox" },
        },
      ],
      reviewerAllowed,
      "deny",
    );
    // Non-delegated sessions keep the generic execute policy for wrapped coordination writes.
    expectDisposition(
      [
        { runtimeMode: "approval-required", cwd },
        { runtimeMode: "approval-required", interactionMode: "default", cwd },
      ],
      [...plannerAllowed.slice(0, 2), ...reviewerAllowed.slice(3)],
      "ask",
    );
    expectDisposition(
      [{ runtimeMode: "auto", interactionMode: "plan", cwd }],
      [...plannerAllowed, ...reviewerAllowed.slice(3)],
      "deny",
    );
  });
});

describe("acpMcpToolApprovalElicitationDisposition", () => {
  it("applies runtime policy only to explicitly tagged MCP approval elicitations", () => {
    const fullAccess: AcpRuntimePolicy = {
      runtimeMode: "full-access",
      cwd: process.cwd(),
    };
    const approvalRequired: AcpRuntimePolicy = {
      runtimeMode: "approval-required",
      cwd: process.cwd(),
    };
    const tagged = {
      sessionId: "session-1",
      message: "Approve this request?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call" },
    } satisfies EffectAcpSchema.CreateElicitationRequest;

    assert.equal(acpMcpToolApprovalElicitationDisposition(fullAccess, tagged), "allow");
    assert.equal(acpMcpToolApprovalElicitationDisposition(approvalRequired, tagged), "ask");
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        { ...fullAccess, approvalPolicy: "on-request" },
        tagged,
      ),
      "ask",
    );
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        {
          runtimeMode: "auto-accept-edits",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
          },
        },
        tagged,
      ),
      "allow",
    );
    const { _meta: _tag, ...untagged } = tagged;
    assert.equal(
      acpMcpToolApprovalElicitationDisposition(
        fullAccess,
        untagged,
        "mcp_tool_call_approval_exec-123",
      ),
      "allow",
    );
    assert.isUndefined(
      acpMcpToolApprovalElicitationDisposition(fullAccess, {
        ...tagged,
        _meta: { codex_approval_kind: "ordinary_form" },
      }),
    );
    assert.isUndefined(
      acpMcpToolApprovalElicitationDisposition(fullAccess, {
        sessionId: "session-1",
        message: "Authenticate",
        mode: "url",
        elicitationId: "elicitation-1",
        url: "https://example.com/login",
        _meta: { codex_approval_kind: "mcp_tool_call" },
      }),
    );
  });
});

describe("client terminal disposition", () => {
  const cwd = NodePath.resolve(process.cwd(), "acp-client-policy-workspace");

  it("asks in approval-required and auto-accept-edits, allows in auto and full access", () => {
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "approval-required", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto-accept-edits", cwd }), "ask");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "auto", cwd }), "allow");
    assert.equal(acpClientExecuteDisposition({ runtimeMode: "full-access", cwd }), "allow");
  });

  it("denies terminals under explicit read-only and workspace-write sandboxes", () => {
    for (const sandboxPolicy of [
      { type: "readOnly" },
      { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    ]) {
      assert.equal(
        acpClientExecuteDisposition({
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy,
        }),
        "deny",
      );
    }
  });
});

describe("makeAcpClientPolicyGrants", () => {
  it("grants terminals only from execute approvals, never from any other approved kind", () => {
    const grants = makeAcpClientPolicyGrants();
    for (const toolKind of ["read", "edit", "switch_mode", "other", "unknown", "browse"]) {
      grants.recordApproval({ toolKind, scope: "session", turnKey: "turn-1" });
    }
    assert.isFalse(grants.allowsExecute("turn-1"));
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    assert.isTrue(grants.allowsExecute("turn-1"));
    assert.isFalse(grants.allowsExecute("turn-2"));
    assert.isFalse(grants.allowsExecute(null));
  });

  it("keeps accept-for-session command grants across turns", () => {
    const grants = makeAcpClientPolicyGrants();
    grants.recordApproval({ toolKind: "execute", scope: "session", turnKey: "turn-1" });
    assert.isTrue(grants.allowsExecute("turn-9"));
    assert.isTrue(grants.allowsExecute(null));
  });

  it("drops a turn's command grant when a later turn approves one", () => {
    const grants = makeAcpClientPolicyGrants();
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-1" });
    grants.recordApproval({ toolKind: "execute", scope: "turn", turnKey: "turn-2" });
    assert.isFalse(grants.allowsExecute("turn-1"));
    assert.isTrue(grants.allowsExecute("turn-2"));
  });
});
