import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import {
  LessonRole,
  LessonSeverity,
  normalizeSimMemoryPath,
  normalizeSimMemoryPaths,
  normalizeSimMemoryRoles,
  SIM_DEFAULT_DOMAIN,
  SIM_DEFAULT_STATUS,
  SIM_MEMORY_DOMAINS,
  SIM_MEMORY_MAX_PATH_LENGTH,
  SIM_MEMORY_MAX_PATHS,
  SIM_MEMORY_MAX_TEXT_LENGTH,
  simLegacyRecordKey,
  SimMemoryCreateInput,
  SimMemoryError,
  SimMemoryFields,
  SimMemoryListInput,
  SimMemoryListResult,
  SimMemoryRecord,
  SimMemoryRecordObservationInput,
  SimMemoryReviseInput,
  SimMemorySetScopeInput,
  SimMemorySetStatusInput,
} from "./simMemory.ts";

const decodeRecordSync = Schema.decodeSync(SimMemoryRecord);
const encodeRecordSync = Schema.encodeSync(SimMemoryRecord);
const decodeRecordExit = Schema.decodeUnknownExit(SimMemoryRecord);
const decodeFieldsExit = Schema.decodeUnknownExit(SimMemoryFields);
const decodeListInputSync = Schema.decodeSync(SimMemoryListInput);
const decodeListResultSync = Schema.decodeSync(SimMemoryListResult);
const decodeCreateInputSync = Schema.decodeSync(SimMemoryCreateInput);
const decodeCreateInputExit = Schema.decodeUnknownExit(SimMemoryCreateInput);
const decodeReviseInputSync = Schema.decodeSync(SimMemoryReviseInput);
const decodeReviseInputExit = Schema.decodeUnknownExit(SimMemoryReviseInput);
const decodeSetScopeInputSync = Schema.decodeSync(SimMemorySetScopeInput);
const decodeSetScopeInputExit = Schema.decodeUnknownExit(SimMemorySetScopeInput);
const decodeSetStatusInputSync = Schema.decodeSync(SimMemorySetStatusInput);
const decodeSetStatusInputExit = Schema.decodeUnknownExit(SimMemorySetStatusInput);
const decodeObservationInputSync = Schema.decodeSync(SimMemoryRecordObservationInput);
const decodeObservationInputExit = Schema.decodeUnknownExit(SimMemoryRecordObservationInput);
const encodeSimMemoryErrorSync = Schema.encodeSync(SimMemoryError);
const encodeAuthErrorSync = Schema.encodeSync(EnvironmentAuthorizationError);

const projectId = ProjectId.make("project-alpha");
const providerInstanceId = ProviderInstanceId.make("codex-primary");

const fullRecordInput = {
  id: simLegacyRecordKey("repo:alpha", "a1b2c3d4"),
  lessonId: "a1b2c3d4",
  projectId,
  scope: "project" as const,
  text: "Always verify scope checks before returning replayed results.",
  rootCause: "Replay cache returned early before checking project membership.",
  rationale: "Project access can change between initial request and retry.",
  predicted: "Replaying cached responses skips authorization if checked after lookup.",
  observed: "Moved project access check ahead of replay lookup and test passed.",
  model: "gpt-5.4",
  providerInstanceId,
  domain: "  security-review  ",
  problemGroup: "rpc-authorization",
  roles: ["coder", "reviewer"] as const,
  paths: ["apps\\server\\src\\rpc.ts", "./packages/contracts/src/simMemory.ts"],
  severity: "high" as const,
  date: "2026-11-27",
  updatedAt: "2026-11-27T12:00:00.000Z",
  occurrences: 3,
  revision: 2,
  status: "revised" as const,
  supersedesId: simLegacyRecordKey("repo:alpha", "00001111"),
  modelStats: [
    {
      model: "gpt-5.4",
      providerInstanceId,
      injections: 4,
      passes: 3,
      fails: 1,
      retries: 0,
      transferStatus: "adapted" as const,
      lastObservedSummary: "Passed after revising prompt rule.",
      lastObservedAt: "2026-11-27T11:55:00.000Z",
    },
  ],
};

describe("SIM memory contracts", () => {
  it("exports canonical default constants and domain list", () => {
    expect(SIM_DEFAULT_DOMAIN).toBe("general");
    expect(SIM_DEFAULT_STATUS).toBe("active");
    expect(SIM_MEMORY_DOMAINS).toEqual([
      "coding",
      "review",
      "planning",
      "testing",
      "ui",
      "ops",
      "general",
    ]);
    expect(LessonRole.literals).toEqual([
      "orchestrator",
      "planner",
      "coder",
      "reviewer",
      "designer",
      "inspector",
    ]);
    expect(LessonSeverity.literals).toEqual(["low", "medium", "high"]);
  });

  it("round-trips a full SimMemoryRecord with trimmed custom domains, paths, and providerInstanceId", () => {
    const decoded = decodeRecordSync(fullRecordInput);
    expect(decoded.domain).toBe("security-review");
    expect(decoded.providerInstanceId).toBe(providerInstanceId);
    expect(decoded.paths).toEqual([
      "apps/server/src/rpc.ts",
      "packages/contracts/src/simMemory.ts",
    ]);
    expect(decoded.modelStats[0]?.providerInstanceId).toBe(providerInstanceId);
    expect(decodeRecordSync(encodeRecordSync(decoded))).toEqual(decoded);
  });

  it("preserves absent legacy fields as undefined without synthesizing defaults", () => {
    const legacyRecord = decodeRecordSync({
      id: simLegacyRecordKey("repo:legacy", "deadbeef"),
      lessonId: "deadbeef",
      scope: "global",
      text: "Legacy lesson entry without optional SIM metadata.",
      date: "2026-10-01",
      updatedAt: "2026-10-01T00:00:00.000Z",
      occurrences: 1,
      revision: 1,
      status: "active",
      modelStats: [],
    });

    expect(legacyRecord.domain).toBeUndefined();
    expect(legacyRecord.rootCause).toBeUndefined();
    expect(legacyRecord.rationale).toBeUndefined();
    expect(legacyRecord.predicted).toBeUndefined();
    expect(legacyRecord.observed).toBeUndefined();
    expect(legacyRecord.model).toBeUndefined();
    expect(legacyRecord.providerInstanceId).toBeUndefined();
    expect(legacyRecord.problemGroup).toBeUndefined();
    expect(legacyRecord.roles).toBeUndefined();
    expect(legacyRecord.paths).toBeUndefined();
    expect(legacyRecord.severity).toBeUndefined();
    expect(legacyRecord.projectId).toBeUndefined();
    expect(legacyRecord.supersedesId).toBeUndefined();
    expect("domain" in legacyRecord).toBe(false);
    expect("rootCause" in legacyRecord).toBe(false);
    expect(decodeRecordSync(encodeRecordSync(legacyRecord))).toEqual(legacyRecord);
  });

  it("builds deterministic length-framed legacy keys that never collide or emit bare local IDs", () => {
    const keyA = simLegacyRecordKey("a:1:b", "c");
    const keyB = simLegacyRecordKey("a", "1:b:1:c");
    const keySame = simLegacyRecordKey("  a:1:b  ", " c ");

    expect(keyA).toBe(keySame);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe("c");
    expect(simLegacyRecordKey("repo-1", "a1b2c3d4")).not.toBe("a1b2c3d4");
    expect(() => simLegacyRecordKey("   ", "a1b2c3d4")).toThrow(RangeError);
    expect(() => simLegacyRecordKey("repo-1", "")).toThrow(RangeError);
  });

  it("normalizes roles and paths using existing lesson conventions", () => {
    expect(normalizeSimMemoryRoles(["reviewer", "coder", "reviewer"])).toEqual([
      "coder",
      "reviewer",
    ]);
    expect(normalizeSimMemoryPath("  ./apps\\server/src/index.ts  ")).toBe(
      "apps/server/src/index.ts",
    );
    expect(normalizeSimMemoryPath("/etc/passwd")).toBeUndefined();
    expect(normalizeSimMemoryPath("C:\\Windows\\win.ini")).toBeUndefined();
    expect(normalizeSimMemoryPath("../secret.ts")).toBeUndefined();
    expect(normalizeSimMemoryPath("src/\u0000bad.ts")).toBeUndefined();
    expect(
      normalizeSimMemoryPaths([
        "src\\a.ts",
        "./src/a.ts",
        "../ignored.ts",
        "packages/contracts/src/**/*.ts",
      ]),
    ).toEqual(["src/a.ts", "packages/contracts/src/**/*.ts"]);
  });

  it("round-trips all six RPC input schemas and list result schema", () => {
    const listEmpty = decodeListInputSync({});
    expect(listEmpty).toEqual({});

    const listFiltered = decodeListInputSync({
      projectIds: [projectId],
    });
    expect(listFiltered.projectIds).toEqual([projectId]);

    const listResult = decodeListResultSync({
      records: [fullRecordInput],
    });
    expect(listResult.records).toHaveLength(1);

    const createGlobal = decodeCreateInputSync({
      requestId: "req-1",
      scope: "global",
      fields: { text: "Global rule", domain: "  custom-ops  " },
    });
    expect(createGlobal.fields.domain).toBe("custom-ops");

    const createProject = decodeCreateInputSync({
      requestId: "req-2",
      scope: "project",
      projectId,
      fields: { text: "Project rule" },
    });
    expect(createProject.projectId).toBe(projectId);

    const revise = decodeReviseInputSync({
      requestId: "req-3",
      id: fullRecordInput.id,
      expectedRevision: 2,
      mode: "supersede",
      fields: { text: "Updated rule text" },
    });
    expect(revise.mode).toBe("supersede");

    const setScopeGlobal = decodeSetScopeInputSync({
      requestId: "req-4",
      id: fullRecordInput.id,
      expectedRevision: 2,
      scope: "global",
    });
    expect(setScopeGlobal.scope).toBe("global");

    const setScopeProject = decodeSetScopeInputSync({
      requestId: "req-5",
      id: fullRecordInput.id,
      expectedRevision: 2,
      scope: "project",
      projectId,
    });
    expect(setScopeProject.projectId).toBe(projectId);

    const setStatus = decodeSetStatusInputSync({
      requestId: "req-6",
      id: fullRecordInput.id,
      expectedRevision: 2,
      status: "retired",
    });
    expect(setStatus.status).toBe("retired");

    const observation = decodeObservationInputSync({
      requestId: "req-7",
      id: fullRecordInput.id,
      model: "claude-sonnet-4",
      providerInstanceId,
      result: "pass",
      summary: "Verification passed cleanly.",
    });
    expect(observation.providerInstanceId).toBe(providerInstanceId);
  });

  it("rejects invalid roles, paths, text length, severity, and custom domain values", () => {
    expect(Exit.isFailure(decodeFieldsExit({ text: "" }))).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "   " }))).toBe(true);
    expect(
      Exit.isFailure(decodeFieldsExit({ text: "x".repeat(SIM_MEMORY_MAX_TEXT_LENGTH + 1) })),
    ).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", roles: ["admin"] }))).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", severity: "critical" }))).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", domain: "   " }))).toBe(true);
    expect(
      Exit.isFailure(
        decodeFieldsExit({
          text: "ok",
          paths: Array.from({ length: SIM_MEMORY_MAX_PATHS + 1 }, (_, i) => `src/file-${i}.ts`),
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decodeFieldsExit({
          text: "ok",
          paths: ["a".repeat(SIM_MEMORY_MAX_PATH_LENGTH + 1)],
        }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", paths: ["../outside.ts"] }))).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", paths: ["/abs/path.ts"] }))).toBe(true);
    expect(Exit.isFailure(decodeFieldsExit({ text: "ok", providerInstanceId: "123-bad" }))).toBe(
      true,
    );
  });

  it("rejects missing projectId for project scope, invalid revisions, statuses, and observation results", () => {
    const { projectId: _omitted, ...projectRecordWithoutId } = fullRecordInput;
    expect(Exit.isFailure(decodeRecordExit(projectRecordWithoutId))).toBe(true);
    expect(Exit.isFailure(decodeRecordExit({ ...fullRecordInput, revision: 0 }))).toBe(true);
    expect(Exit.isFailure(decodeRecordExit({ ...fullRecordInput, occurrences: 0 }))).toBe(true);

    expect(
      Exit.isFailure(
        decodeCreateInputExit({
          requestId: "req-1",
          scope: "project",
          fields: { text: "Needs project id" },
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeSetScopeInputExit({
          requestId: "req-2",
          id: fullRecordInput.id,
          expectedRevision: 1,
          scope: "project",
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeReviseInputExit({
          requestId: "req-3",
          id: fullRecordInput.id,
          expectedRevision: 0,
          mode: "update_in_place",
          fields: { text: "Revised" },
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeReviseInputExit({
          requestId: "req-4",
          id: fullRecordInput.id,
          expectedRevision: 1,
          mode: "replace_all",
          fields: { text: "Revised" },
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeSetScopeInputExit({
          requestId: "req-5",
          id: fullRecordInput.id,
          expectedRevision: 0,
          scope: "global",
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isFailure(
        decodeSetStatusInputExit({
          requestId: "req-6",
          id: fullRecordInput.id,
          expectedRevision: 0,
          status: "active",
        }),
      ),
    ).toBe(true);

    for (const invalidStatus of ["revised", "superseded", "archived"]) {
      expect(
        Exit.isFailure(
          decodeSetStatusInputExit({
            requestId: "req-7",
            id: fullRecordInput.id,
            expectedRevision: 1,
            status: invalidStatus,
          }),
        ),
      ).toBe(true);
    }

    expect(
      Exit.isFailure(
        decodeObservationInputExit({
          requestId: "req-8",
          id: fullRecordInput.id,
          model: "gpt-5.4",
          result: "skipped",
          summary: "Not a valid result.",
        }),
      ),
    ).toBe(true);
  });

  it("assigns read and operate client scopes for all six SIM RPC methods", () => {
    expect(clientRpcRequiredScopes(WS_METHODS.simMemoryList, {})).toEqual([
      AuthOrchestrationReadScope,
    ]);
    for (const method of [
      WS_METHODS.simMemoryCreate,
      WS_METHODS.simMemoryRevise,
      WS_METHODS.simMemorySetScope,
      WS_METHODS.simMemorySetStatus,
      WS_METHODS.simMemoryRecordObservation,
    ]) {
      expect(clientRpcRequiredScopes(method, {})).toEqual([AuthOrchestrationOperateScope]);
    }
  });

  it("registers all six SIM endpoints in WsRpcGroup with SimMemoryError support", () => {
    const expectedMethods = [
      [WS_METHODS.simMemoryList, "simMemory.list"],
      [WS_METHODS.simMemoryCreate, "simMemory.create"],
      [WS_METHODS.simMemoryRevise, "simMemory.revise"],
      [WS_METHODS.simMemorySetScope, "simMemory.setScope"],
      [WS_METHODS.simMemorySetStatus, "simMemory.setStatus"],
      [WS_METHODS.simMemoryRecordObservation, "simMemory.recordObservation"],
    ] as const;

    const simError = new SimMemoryError({
      reason: "revision_conflict",
      message: "Expected revision 2, found 3.",
      recordId: fullRecordInput.id,
    });
    const authError = new EnvironmentAuthorizationError({
      requiredScope: AuthOrchestrationOperateScope,
      message: "Missing scope.",
    });

    for (const [method, wireTag] of expectedMethods) {
      expect(method).toBe(wireTag);
      const rpc = WsRpcGroup.requests.get(method);
      expect(rpc).toBeDefined();
      if (rpc === undefined) continue;

      const decodeError = Schema.decodeUnknownExit(rpc.errorSchema);
      expect(Exit.isSuccess(decodeError(encodeSimMemoryErrorSync(simError)))).toBe(true);
      expect(Exit.isSuccess(decodeError(encodeAuthErrorSync(authError)))).toBe(true);
    }

    const listRpc = WsRpcGroup.requests.get(WS_METHODS.simMemoryList);
    if (listRpc === undefined) throw new Error("simMemory.list is not registered");
    const decodeListSuccess = Schema.decodeUnknownExit(listRpc.successSchema);
    expect(Exit.isSuccess(decodeListSuccess({ records: [fullRecordInput] }))).toBe(true);

    const createRpc = WsRpcGroup.requests.get(WS_METHODS.simMemoryCreate);
    if (createRpc === undefined) throw new Error("simMemory.create is not registered");
    const decodeCreatePayload = Schema.decodeUnknownExit(createRpc.payloadSchema);
    const decodeCreateSuccess = Schema.decodeUnknownExit(createRpc.successSchema);
    expect(
      Exit.isFailure(
        decodeCreatePayload({
          requestId: "req-1",
          scope: "project",
          fields: { text: "Missing projectId" },
        }),
      ),
    ).toBe(true);
    expect(Exit.isSuccess(decodeCreateSuccess(fullRecordInput))).toBe(true);
  });
});
