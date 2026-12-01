import {
  EnvironmentId,
  ProjectId,
  SIM_MEMORY_MAX_DOMAIN_LENGTH,
  SIM_MEMORY_MAX_GROUP_LENGTH,
  SIM_MEMORY_MAX_ID_LENGTH,
  SIM_MEMORY_MAX_IDENTIFIER_LENGTH,
  simLegacyRecordKey,
  type SimMemoryCreateInput,
  type SimMemoryRecord,
  type SimMemoryRecordObservationInput,
  type SimMemoryReviseInput,
  type SimMemorySetScopeInput,
  type SimMemorySetStatusInput,
} from "@egresscode/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { resolveSettingsScope } from "../settingsScope";
import { retainSettingsScope, validateSettingsRouteSearch } from "../settingsScopeNavigation";
import {
  buildMemoryLedgerCreateSearch,
  buildMemoryLedgerRecordSearch,
  clearMemoryLedgerAction,
  clearMemoryLedgerSelection,
  deriveAuthorizedDistilledLegacyKey,
  extractMemoryLedgerScopeSearch,
  memoryLedgerScopeKey,
  memoryLedgerSearchToFilter,
  projectLabelMapKey,
  resolveDistilledLessonRecord,
  resolveMemoryLedgerBeforeLoadRedirect,
  resolveMemoryLedgerSelection,
  updateMemoryLedgerSearch,
  validateMemoryLedgerSearch,
  type SimMemoryConfirmActionDialogProps,
  type SimMemoryEditorDialogProps,
  type SimMemoryEnvironmentRecord,
  type SimMemoryLedgerSearch,
  type SimMemoryObservationDialogProps,
} from "./simMemoryLedger.logic";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
const PROJECT_ALPHA = ProjectId.make("proj-alpha");
const PROJECT_BETA = ProjectId.make("proj-beta");
const PROJECT_UNAUTHORIZED = ProjectId.make("proj-secret");

const CHECKOUT_SCOPE = {
  project: "repository:eccode",
  machine: "env-remote",
  checkout: "env-remote:/home/user/Egress Code",
};

function makeRecord(overrides: Partial<SimMemoryRecord> = {}): SimMemoryRecord {
  const scope = overrides.scope ?? "project";
  return {
    id: overrides.id ?? "rec-1",
    lessonId: overrides.lessonId ?? "b35889bc",
    scope,
    ...(scope === "project" ? { projectId: overrides.projectId ?? PROJECT_ALPHA } : {}),
    text: overrides.text ?? "Verify scope boundaries before writing ledger entries.",
    date: overrides.date ?? "2026-11-27",
    updatedAt: overrides.updatedAt ?? "2026-11-27T12:00:00.000Z",
    occurrences: overrides.occurrences ?? 1,
    revision: overrides.revision ?? 1,
    status: overrides.status ?? "active",
    modelStats: overrides.modelStats ?? [],
    ...(overrides.domain === undefined ? {} : { domain: overrides.domain }),
    ...(overrides.problemGroup === undefined ? {} : { problemGroup: overrides.problemGroup }),
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
    ...(overrides.supersedesId === undefined ? {} : { supersedesId: overrides.supersedesId }),
  };
}

function makeEntry(
  environmentId: EnvironmentId,
  overrides: Partial<SimMemoryRecord> = {},
): SimMemoryEnvironmentRecord {
  return {
    environmentId,
    record: makeRecord(overrides),
  };
}

function createMemorySettingsRouter(
  initialEntry = "/settings/general",
  options?: { readonly isServer?: boolean },
) {
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    beforeLoad: ({ location }) => {
      if (location.pathname === "/settings") {
        throw redirect({ to: "/settings/general", replace: true });
      }
    },
  });
  const general = createRoute({ getParentRoute: () => settings, path: "general" });
  const memory = createRoute({
    getParentRoute: () => settings,
    path: "memory",
    validateSearch: validateMemoryLedgerSearch,
    beforeLoad: ({ location, search }) => {
      const href = resolveMemoryLedgerBeforeLoadRedirect({
        searchStr: location.searchStr,
        search,
      });
      if (href !== null) {
        throw redirect({ href, replace: true });
      }
    },
  });

  const buildRouter = () =>
    createRouter({
      routeTree: root.addChildren([settings.addChildren([general, memory])]),
      history: createMemoryHistory({ initialEntries: [initialEntry] }),
      ...(options?.isServer === undefined
        ? {}
        : { isServer: options.isServer, origin: "http://localhost" }),
    });

  if (options?.isServer !== false) {
    return buildRouter();
  }

  // TanStack Router's client constructor calls setupScrollRestoration and registers self.__TSR_ROUTER__ once during construction.
  const globals = globalThis as Record<string, unknown>;
  const saved = {
    hasHistory: Object.hasOwn(globals, "history"),
    history: globals.history,
    hasDocument: Object.hasOwn(globals, "document"),
    document: globals.document,
    hasSelf: Object.hasOwn(globals, "self"),
    self: globals.self,
    hasAddEventListener: Object.hasOwn(globals, "addEventListener"),
    addEventListener: globals.addEventListener,
  };
  globals.history = { scrollRestoration: "auto" };
  globals.document = { addEventListener: () => {} };
  globals.self = {};
  globals.addEventListener = () => {};
  try {
    return buildRouter();
  } finally {
    if (saved.hasHistory) globals.history = saved.history;
    else delete globals.history;
    if (saved.hasDocument) globals.document = saved.document;
    else delete globals.document;
    if (saved.hasSelf) globals.self = saved.self;
    else delete globals.self;
    if (saved.hasAddEventListener) globals.addEventListener = saved.addEventListener;
    else delete globals.addEventListener;
  }
}

async function loadAndSettleMemorySettingsRouter(
  initialEntry: string,
  options: { readonly isServer: boolean },
) {
  let router = createMemorySettingsRouter(initialEntry, options);
  await router.load();
  let redirects = 0;
  while (router.state.redirect !== undefined) {
    redirects += 1;
    expect(redirects).toBeLessThanOrEqual(5);
    const nextHref = router.state.redirect.options.href;
    expect(typeof nextHref).toBe("string");
    router = createMemorySettingsRouter(nextHref!, options);
    await router.load();
  }
  return router;
}

describe("validateMemoryLedgerSearch", () => {
  it("preserves parent project, machine, and checkout alongside valid ledger parameters", () => {
    const validated = validateMemoryLedgerSearch({
      ...CHECKOUT_SCOPE,
      environmentId: "  env-remote  ",
      recordId: "  rec-42  ",
      problemGroup: "  Build   flakiness  ",
      model: "  gpt-5.4  ",
      domain: "  Testing  ",
      scope: "project",
      status: "revised",
      action: "create",
    });

    expect(validated).toEqual({
      ...CHECKOUT_SCOPE,
      environmentId: ENV_REMOTE,
      recordId: "rec-42",
      problemGroup: "Build flakiness",
      model: "gpt-5.4",
      domain: "testing",
      scope: "project",
      status: "revised",
      action: "create",
    });
  });

  it("accepts trimmed nonempty custom domains with Unicode normalization", () => {
    const decomposed = "Release\u0020\u0020Cafe\u0301";
    const validated = validateMemoryLedgerSearch({
      domain: `  ${decomposed}  `,
      problemGroup: `  Group  Cafe\u0301  `,
      model: "  claude-sonnet-4-6  ",
    });

    expect(validated).toEqual({
      domain: "Release Caf\u00e9",
      problemGroup: "Group Caf\u00e9",
      model: "claude-sonnet-4-6",
    });
  });

  const malformedCases: ReadonlyArray<{
    readonly label: string;
    readonly raw: Record<string, unknown>;
    readonly expected: SimMemoryLedgerSearch;
  }> = [
    {
      label: "unknown keys and privileged action names",
      raw: {
        action: "delete",
        scope: "all",
        status: "archived",
        admin: true,
        projectId: "proj-secret",
        recordId: "rec-1",
      },
      expected: { recordId: "rec-1" },
    },
    {
      label: "uppercase/whitespace enum spoofing and prototype keys",
      raw: {
        scope: "PROJECT",
        status: " active ",
        action: "CREATE",
        __proto__: "polluted",
        constructor: "bad",
      },
      expected: {},
    },
    {
      label: "non-string parameter values",
      raw: {
        project: 42,
        machine: ["env-local"],
        checkout: { path: "/repo" },
        environmentId: ["env-local", "env-remote"],
        recordId: 123,
        problemGroup: true,
        model: null,
        domain: { name: "testing" },
        scope: ["global"],
        status: 1,
        action: true,
      },
      expected: {},
    },
    {
      label: "blank and whitespace-only values",
      raw: {
        project: "   ",
        machine: "\t",
        checkout: "",
        environmentId: "   ",
        recordId: "   ",
        problemGroup: "   ",
        model: "   ",
        domain: "   ",
      },
      expected: {},
    },
    {
      label: "control characters, C1 controls, and line separators",
      raw: {
        environmentId: "env-local\u0000evil",
        recordId: "rec-1\nrec-2",
        problemGroup: "group\u0007bell",
        model: "gpt-5\r\n",
        domain: "ops\u2028inject",
      },
      expected: {},
    },
    {
      label: "C1 control characters (U+0080-U+009F)",
      raw: {
        environmentId: "env\u0080local",
        recordId: "rec\u009b1",
        problemGroup: "group\u008falpha",
        model: "gpt-5\u0085next",
        domain: "ops\u009fcustom",
      },
      expected: {},
    },
    {
      label: "ill-formed UTF-16 surrogates across all string search params",
      raw: {
        project: "proj\uD800bad",
        machine: "\uDC00",
        checkout: "repo\uDC00\uD800bad",
        environmentId: "\uD800",
        recordId: "rec\uDC001",
        problemGroup: "group\uD800alpha",
        model: "gpt-\uDC00",
        domain: "ops\uD800custom",
        action: "create",
      },
      expected: {},
    },
    {
      label: "valid UTF-16 surrogate pairs (emoji) pass validation",
      raw: {
        project: "proj-\uD83D\uDE80",
        machine: "env-\uD83D\uDE80",
        checkout: "repo-\uD83D\uDE80",
        environmentId: "env-\uD83D\uDE80",
        recordId: "rec-\uD83D\uDE80",
        problemGroup: "Launch \uD83D\uDE80",
        model: "model-\uD83D\uDE80",
        domain: "ops-\uD83D\uDE80",
        action: "create",
      },
      expected: {
        project: "proj-\uD83D\uDE80",
        machine: "env-\uD83D\uDE80",
        checkout: "repo-\uD83D\uDE80",
        environmentId: EnvironmentId.make("env-\uD83D\uDE80"),
        recordId: "rec-\uD83D\uDE80",
        problemGroup: "Launch \uD83D\uDE80",
        model: "model-\uD83D\uDE80",
        domain: "ops-\uD83D\uDE80",
        action: "create",
      },
    },
    {
      label: "malformed explicit environmentId clears dependent recordId and action",
      raw: {
        ...CHECKOUT_SCOPE,
        environmentId: ["remote"],
        recordId: "rec-1",
        scope: "global",
        action: "create",
        domain: "testing",
      },
      expected: {
        ...CHECKOUT_SCOPE,
        scope: "global",
        domain: "testing",
      },
    },
    {
      label: "C1-corrupted explicit environmentId clears dependent recordId and action",
      raw: {
        environmentId: "env\u009bremote",
        recordId: "rec-1",
        action: "create",
      },
      expected: {},
    },
    {
      label: "blank explicit environmentId clears dependent recordId and action",
      raw: {
        environmentId: "   ",
        recordId: "rec-1",
        action: "create",
      },
      expected: {},
    },
    {
      label: "malformed explicit recordEnvironmentId clears dependent recordId and action",
      raw: {
        ...CHECKOUT_SCOPE,
        recordEnvironmentId: ["remote"],
        recordId: "rec-1",
        scope: "global",
        action: "create",
        domain: "testing",
      },
      expected: {
        ...CHECKOUT_SCOPE,
        scope: "global",
        domain: "testing",
      },
    },
    {
      label: "orphan recordEnvironmentId without recordId drops cleanly",
      raw: {
        recordEnvironmentId: "remote",
        domain: "testing",
      },
      expected: {
        domain: "testing",
      },
    },
    {
      label: "over-length values drop rather than truncate",
      raw: {
        environmentId: "e".repeat(SIM_MEMORY_MAX_ID_LENGTH + 1),
        recordEnvironmentId: "e".repeat(SIM_MEMORY_MAX_ID_LENGTH + 1),
        recordId: "r".repeat(SIM_MEMORY_MAX_ID_LENGTH + 1),
        problemGroup: "g".repeat(SIM_MEMORY_MAX_GROUP_LENGTH + 1),
        model: "m".repeat(SIM_MEMORY_MAX_IDENTIFIER_LENGTH + 1),
        domain: "d".repeat(SIM_MEMORY_MAX_DOMAIN_LENGTH + 1),
      },
      expected: {},
    },
    {
      label: "exact max-length values are accepted",
      raw: {
        environmentId: "e".repeat(SIM_MEMORY_MAX_ID_LENGTH),
        recordId: "r".repeat(SIM_MEMORY_MAX_ID_LENGTH),
        problemGroup: "g".repeat(SIM_MEMORY_MAX_GROUP_LENGTH),
        model: "m".repeat(SIM_MEMORY_MAX_IDENTIFIER_LENGTH),
        domain: "d".repeat(SIM_MEMORY_MAX_DOMAIN_LENGTH),
      },
      expected: {
        recordEnvironmentId: EnvironmentId.make("e".repeat(SIM_MEMORY_MAX_ID_LENGTH)),
        recordId: "r".repeat(SIM_MEMORY_MAX_ID_LENGTH),
        problemGroup: "g".repeat(SIM_MEMORY_MAX_GROUP_LENGTH),
        model: "m".repeat(SIM_MEMORY_MAX_IDENTIFIER_LENGTH),
        domain: "d".repeat(SIM_MEMORY_MAX_DOMAIN_LENGTH),
      },
    },
  ];

  it.each(malformedCases)("drops malformed input safely: $label", ({ raw, expected }) => {
    expect(validateMemoryLedgerSearch(raw)).toEqual(expected);
  });

  it("rejects every C1 control character (U+0080-U+009F) across all ledger string parameters", () => {
    for (let codePoint = 0x80; codePoint <= 0x9f; codePoint += 1) {
      const ch = String.fromCharCode(codePoint);
      expect(
        validateMemoryLedgerSearch({
          environmentId: `env${ch}1`,
          recordEnvironmentId: `renv${ch}1`,
          recordId: `rec${ch}1`,
          problemGroup: `group${ch}1`,
          model: `model${ch}1`,
          domain: `domain${ch}1`,
        }),
      ).toEqual({});
    }
  });

  it("handles null-prototype and non-object inputs defensively without throwing", () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      scope: "global",
      status: "retired",
      action: "create",
    });
    expect(validateMemoryLedgerSearch(nullProto)).toEqual({
      scope: "global",
      status: "retired",
      action: "create",
    });
    expect(validateMemoryLedgerSearch(null as unknown as Record<string, unknown>)).toEqual({});
  });

  it("retains orphan checkout so parent scope resolver can report unavailable instead of widening to all", () => {
    expect(validateMemoryLedgerSearch({ checkout: CHECKOUT_SCOPE.checkout })).toEqual({
      checkout: CHECKOUT_SCOPE.checkout,
    });
  });

  it("preserves explicit invalid parent machine as unavailable and clears dependent targets when explicit parent scope is dropped", () => {
    expect(validateMemoryLedgerSearch({ machine: "a\tb", recordId: "r" })).toEqual({
      machine: "a\tb",
      recordId: "r",
    });
    expect(
      validateMemoryLedgerSearch({
        machine: ["remote"],
        recordId: "r",
        scope: "global",
        action: "create",
      }),
    ).toEqual({
      scope: "global",
    });
    expect(
      validateMemoryLedgerSearch({
        machine: "   ",
        recordId: "r",
        scope: "global",
        action: "create",
      }),
    ).toEqual({
      scope: "global",
    });
  });
});

describe("search helpers and scope key stability", () => {
  it("computes a scope key that ignores filter, record, and action changes", () => {
    const baseKey = memoryLedgerScopeKey(CHECKOUT_SCOPE);
    const withFilters = validateMemoryLedgerSearch({
      ...CHECKOUT_SCOPE,
      environmentId: ENV_REMOTE,
      recordId: "rec-1",
      domain: "testing",
      model: "gpt-5.4",
      problemGroup: "CI",
      scope: "project",
      status: "active",
      action: "create",
    });

    expect(memoryLedgerScopeKey(withFilters)).toBe(baseKey);
    expect(extractMemoryLedgerScopeSearch(withFilters)).toEqual(CHECKOUT_SCOPE);
    expect(memoryLedgerScopeKey({ ...CHECKOUT_SCOPE, machine: "env-local" })).not.toBe(baseKey);
  });

  it("uses environmentId as a list filter only when recordId is absent", () => {
    const selectionSearch = validateMemoryLedgerSearch({
      project: CHECKOUT_SCOPE.project,
      environmentId: ENV_REMOTE,
      recordId: "rec-1",
      domain: "testing",
    });
    expect(memoryLedgerSearchToFilter(selectionSearch)).toEqual({
      domain: "testing",
    });

    const envFilterSearch = validateMemoryLedgerSearch({
      project: CHECKOUT_SCOPE.project,
      environmentId: ENV_REMOTE,
      domain: "testing",
    });
    expect(
      memoryLedgerSearchToFilter(envFilterSearch, { query: "lint", problemGroup: null }),
    ).toEqual({
      environmentId: ENV_REMOTE,
      domain: "testing",
      query: "lint",
      problemGroup: null,
    });

    const problemGroupSearch = validateMemoryLedgerSearch({
      project: CHECKOUT_SCOPE.project,
      problemGroup: "Race conditions",
    });
    expect(
      memoryLedgerSearchToFilter(problemGroupSearch, { query: "lint", problemGroup: null }),
    ).toEqual({
      problemGroup: "Race conditions",
      query: "lint",
    });
  });

  it("updates and clears selection/action while preserving parent scope and filters", () => {
    const recordSearch = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_REMOTE, id: "rec-9" },
      CHECKOUT_SCOPE,
      { domain: "review", status: "active" },
    );
    expect(recordSearch).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-9",
      domain: "review",
      status: "active",
    });

    expect(clearMemoryLedgerSelection(recordSearch)).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "review",
      status: "active",
    });
    expect(
      clearMemoryLedgerSelection(
        { ...recordSearch, environmentId: ENV_LOCAL },
        { preserveEnvironmentFilter: true },
      ),
    ).toEqual({
      ...CHECKOUT_SCOPE,
      environmentId: ENV_LOCAL,
      domain: "review",
      status: "active",
    });

    const createSearch = buildMemoryLedgerCreateSearch(CHECKOUT_SCOPE, {
      domain: "ops",
      scope: "project",
    });
    expect(createSearch).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "ops",
      scope: "project",
      action: "create",
    });
    expect(clearMemoryLedgerAction(createSearch)).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "ops",
      scope: "project",
    });
    expect(
      updateMemoryLedgerSearch(createSearch, {
        status: "retired",
        action: "delete" as unknown as SimMemoryLedgerSearch["action"],
      }),
    ).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "ops",
      scope: "project",
      status: "retired",
    });
  });

  it("carries only the list environment when switching records", () => {
    const key = { environmentId: ENV_LOCAL, id: "next" };
    const legacy: SimMemoryLedgerSearch = {
      project: PROJECT_ALPHA,
      environmentId: ENV_REMOTE,
      recordId: "prior",
    };
    const canonical = { ...legacy, recordEnvironmentId: ENV_REMOTE };
    const next = { project: PROJECT_ALPHA, recordEnvironmentId: ENV_LOCAL, recordId: "next" };

    expect(buildMemoryLedgerRecordSearch(key, legacy, legacy)).toEqual(next);
    expect(buildMemoryLedgerRecordSearch(key, canonical, canonical)).toEqual({
      ...next,
      environmentId: ENV_REMOTE,
    });
  });

  it("distinguishes explicit blank parent scope from absent scope in buildMemoryLedgerRecordSearch and buildMemoryLedgerCreateSearch", () => {
    const remoteEntry = makeEntry(ENV_REMOTE, { id: "rec-9", text: "Remote rule" });

    // Absent parent scope keeps record links selectable and create links active
    expect(
      buildMemoryLedgerRecordSearch({ environmentId: ENV_REMOTE, id: "rec-9" }, undefined, {
        domain: "review",
      }),
    ).toEqual({
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-9",
      domain: "review",
    });
    expect(
      buildMemoryLedgerRecordSearch(
        { environmentId: ENV_REMOTE, id: "rec-9" },
        {},
        {
          domain: "review",
        },
      ),
    ).toEqual({
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-9",
      domain: "review",
    });
    expect(buildMemoryLedgerCreateSearch(undefined, { domain: "ops", scope: "project" })).toEqual({
      domain: "ops",
      scope: "project",
      action: "create",
    });
    expect(buildMemoryLedgerCreateSearch({}, { domain: "ops", scope: "project" })).toEqual({
      domain: "ops",
      scope: "project",
      action: "create",
    });

    // Explicit blank parent scope clears dependent recordId/action to match direct validation
    const blankProjectRecord = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_REMOTE, id: "rec-9" },
      { project: "  " },
      { domain: "review" },
    );
    expect(blankProjectRecord).toEqual(
      validateMemoryLedgerSearch({
        project: "  ",
        recordEnvironmentId: ENV_REMOTE,
        recordId: "rec-9",
        domain: "review",
      }),
    );
    expect(blankProjectRecord.project).toBeUndefined();
    expect(blankProjectRecord.recordId).toBeUndefined();
    expect(resolveMemoryLedgerSelection([remoteEntry], blankProjectRecord)).toEqual({
      kind: "none",
    });

    const blankMachineRecord = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_REMOTE, id: "rec-9" },
      { machine: "  " },
    );
    expect(blankMachineRecord.machine).toBeUndefined();
    expect(blankMachineRecord.recordId).toBeUndefined();

    const blankMachineCreate = buildMemoryLedgerCreateSearch(
      { machine: "  " },
      { domain: "ops", scope: "project" },
    );
    expect(blankMachineCreate).toEqual(
      validateMemoryLedgerSearch({
        machine: "  ",
        domain: "ops",
        scope: "project",
        action: "create",
      }),
    );
    expect(blankMachineCreate.machine).toBeUndefined();
    expect(blankMachineCreate.action).toBeUndefined();

    const blankProjectCreate = buildMemoryLedgerCreateSearch(
      { project: "  " },
      { environmentId: ENV_REMOTE, domain: "ops" },
    );
    expect(blankProjectCreate.project).toBeUndefined();
    expect(blankProjectCreate.action).toBeUndefined();

    const blankCheckoutCreate = buildMemoryLedgerCreateSearch(
      { checkout: "   " },
      { domain: "ops" },
    );
    expect(blankCheckoutCreate.checkout).toBeUndefined();
    expect(blankCheckoutCreate.action).toBeUndefined();
  });

  it("whitelists filter and default fields in buildMemoryLedgerRecordSearch and buildMemoryLedgerCreateSearch against wider search objects", () => {
    const widerSearch = {
      project: PROJECT_ALPHA,
      machine: "env-remote",
      checkout: "/repo/wt",
      environmentId: ENV_REMOTE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "stale-rec",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "active",
      action: "create",
      unknownKey: "leak",
    } as SimMemoryLedgerSearch & { readonly unknownKey: string };

    const recordResult = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_LOCAL, id: "rec-local-1" },
      {},
      widerSearch,
    );
    expect(recordResult).toEqual({
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "active",
    });
    expect(Object.hasOwn(recordResult, "environmentId")).toBe(false);
    expect(Object.hasOwn(recordResult, "machine")).toBe(false);
    expect(Object.hasOwn(recordResult, "project")).toBe(false);
    expect(Object.hasOwn(recordResult, "checkout")).toBe(false);
    expect(Object.hasOwn(recordResult, "action")).toBe(false);
    expect(Object.hasOwn(recordResult, "unknownKey")).toBe(false);

    const scopedRecordResult = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_LOCAL, id: "rec-local-1" },
      { machine: "env-local" },
      widerSearch,
    );
    expect(scopedRecordResult).toEqual({
      machine: "env-local",
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "active",
    });
    expect(Object.hasOwn(scopedRecordResult, "project")).toBe(false);
    expect(Object.hasOwn(scopedRecordResult, "checkout")).toBe(false);

    const legacyWiderSearch = {
      project: PROJECT_ALPHA,
      machine: "env-remote",
      checkout: "/repo/wt",
      environmentId: ENV_REMOTE,
      recordId: "stale-rec",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "active",
      action: "create",
      unknownKey: "leak",
    } as SimMemoryLedgerSearch & { readonly unknownKey: string };

    const fromLegacyRecordResult = buildMemoryLedgerRecordSearch(
      { environmentId: ENV_LOCAL, id: "rec-local-1" },
      { project: PROJECT_ALPHA },
      legacyWiderSearch,
    );
    expect(fromLegacyRecordResult).toEqual({
      project: PROJECT_ALPHA,
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "active",
    });
    expect(Object.hasOwn(fromLegacyRecordResult, "environmentId")).toBe(false);

    const fromLegacyCreateResult = buildMemoryLedgerCreateSearch(
      { project: PROJECT_ALPHA },
      legacyWiderSearch,
    );
    expect(fromLegacyCreateResult).toEqual({
      project: PROJECT_ALPHA,
      domain: "review",
      problemGroup: "pg-1",
      scope: "project",
      action: "create",
    });
    expect(Object.hasOwn(fromLegacyCreateResult, "environmentId")).toBe(false);

    const fromFilteredListSearch: SimMemoryLedgerSearch = {
      project: PROJECT_ALPHA,
      environmentId: ENV_REMOTE,
      domain: "review",
    };
    expect(
      buildMemoryLedgerRecordSearch(
        { environmentId: ENV_LOCAL, id: "rec-local-1" },
        fromFilteredListSearch,
        fromFilteredListSearch,
      ),
    ).toEqual({
      project: PROJECT_ALPHA,
      environmentId: ENV_REMOTE,
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
      domain: "review",
    });
    expect(buildMemoryLedgerCreateSearch(fromFilteredListSearch, fromFilteredListSearch)).toEqual({
      project: PROJECT_ALPHA,
      environmentId: ENV_REMOTE,
      domain: "review",
      action: "create",
    });

    const fromUnscopedLegacySearch: SimMemoryLedgerSearch = {
      environmentId: ENV_REMOTE,
      recordId: "stale-rec",
      domain: "review",
    };
    expect(
      buildMemoryLedgerRecordSearch(
        { environmentId: ENV_LOCAL, id: "rec-local-1" },
        fromUnscopedLegacySearch,
        fromUnscopedLegacySearch,
      ),
    ).toEqual({
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
      domain: "review",
    });
    expect(
      buildMemoryLedgerCreateSearch(fromUnscopedLegacySearch, fromUnscopedLegacySearch),
    ).toEqual({
      domain: "review",
      action: "create",
    });

    const createResult = buildMemoryLedgerCreateSearch({}, widerSearch);
    expect(createResult).toEqual({
      environmentId: ENV_REMOTE,
      domain: "review",
      problemGroup: "pg-1",
      scope: "project",
      action: "create",
    });
    expect(Object.hasOwn(createResult, "machine")).toBe(false);
    expect(Object.hasOwn(createResult, "project")).toBe(false);
    expect(Object.hasOwn(createResult, "checkout")).toBe(false);
    expect(Object.hasOwn(createResult, "recordId")).toBe(false);
    expect(Object.hasOwn(createResult, "recordEnvironmentId")).toBe(false);
    expect(Object.hasOwn(createResult, "model")).toBe(false);
    expect(Object.hasOwn(createResult, "status")).toBe(false);
    expect(Object.hasOwn(createResult, "unknownKey")).toBe(false);

    const widerCreateWithoutEnv = {
      project: PROJECT_ALPHA,
      machine: "env-remote",
      checkout: "/repo/wt",
      recordEnvironmentId: ENV_REMOTE,
      recordId: "stale-rec",
      problemGroup: "pg-1",
      model: "gpt-5",
      domain: "review",
      scope: "project",
      status: "retired",
      unknownKey: "leak",
    } as SimMemoryLedgerSearch & { readonly unknownKey: string };
    const allEnvCreateResult = buildMemoryLedgerCreateSearch({}, widerCreateWithoutEnv);
    expect(allEnvCreateResult).toEqual({
      domain: "review",
      problemGroup: "pg-1",
      scope: "project",
      action: "create",
    });
    expect(Object.hasOwn(allEnvCreateResult, "environmentId")).toBe(false);
    expect(Object.hasOwn(allEnvCreateResult, "machine")).toBe(false);
    expect(Object.hasOwn(allEnvCreateResult, "project")).toBe(false);
    expect(Object.hasOwn(allEnvCreateResult, "checkout")).toBe(false);
    expect(Object.hasOwn(allEnvCreateResult, "unknownKey")).toBe(false);

    const inheritedFilters = Object.create({
      domain: "coding",
      problemGroup: "inherited-group",
      environmentId: ENV_REMOTE,
    }) as Pick<SimMemoryLedgerSearch, "problemGroup" | "model" | "domain" | "scope" | "status">;
    expect(
      buildMemoryLedgerRecordSearch(
        { environmentId: ENV_LOCAL, id: "rec-local-1" },
        {},
        inheritedFilters,
      ),
    ).toEqual({
      recordEnvironmentId: ENV_LOCAL,
      recordId: "rec-local-1",
    });
    expect(
      buildMemoryLedgerCreateSearch(
        {},
        inheritedFilters as Pick<
          SimMemoryLedgerSearch,
          "environmentId" | "domain" | "problemGroup" | "scope"
        >,
      ),
    ).toEqual({
      action: "create",
    });
  });

  it.each([
    ["domain", " OPS ", "ops"],
    ["problemGroup", " auth ", "auth"],
    ["scope", "global", "global"],
  ] as const)(
    "validates the optional %s Create default independently of the environment",
    (key, valid, normalized) => {
      const current = { environmentId: ENV_REMOTE };
      for (const value of [null, "", "   "]) {
        const result = buildMemoryLedgerCreateSearch(current, { [key]: value });
        expect(result).toEqual({ environmentId: ENV_REMOTE });
      }
      expect(buildMemoryLedgerCreateSearch(current, { [key]: undefined })).toEqual({
        environmentId: ENV_REMOTE,
        action: "create",
      });
      expect(buildMemoryLedgerCreateSearch(current, { [key]: valid })).toEqual({
        environmentId: ENV_REMOTE,
        [key]: normalized,
        action: "create",
      });
    },
  );

  it("builds collision-free project label keys across environments", () => {
    expect(projectLabelMapKey(ENV_LOCAL, PROJECT_ALPHA)).not.toBe(
      projectLabelMapKey(ENV_REMOTE, PROJECT_ALPHA),
    );
    expect(projectLabelMapKey(EnvironmentId.make("a:b"), ProjectId.make("c"))).not.toBe(
      projectLabelMapKey(EnvironmentId.make("a"), ProjectId.make("b:c")),
    );
  });
});

describe("resolveMemoryLedgerSelection", () => {
  it("distinguishes colliding record IDs across environments using environmentId + record.id", () => {
    const localEntry = makeEntry(ENV_LOCAL, { id: "shared-id", text: "Local rule" });
    const remoteEntry = makeEntry(ENV_REMOTE, { id: "shared-id", text: "Remote rule" });
    const entries = [localEntry, remoteEntry];

    const selectedRemote = resolveMemoryLedgerSelection(entries, {
      environmentId: ENV_REMOTE,
      recordId: "shared-id",
    });
    expect(selectedRemote).toEqual({
      kind: "selected",
      key: { environmentId: ENV_REMOTE, id: "shared-id" },
      entry: remoteEntry,
    });

    const selectedLocal = resolveMemoryLedgerSelection(entries, {
      environmentId: ENV_LOCAL,
      recordId: "shared-id",
    });
    expect(selectedLocal).toEqual({
      kind: "selected",
      key: { environmentId: ENV_LOCAL, id: "shared-id" },
      entry: localEntry,
    });

    const selectedByRecordEnv = resolveMemoryLedgerSelection(entries, {
      environmentId: ENV_LOCAL,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "shared-id",
    });
    expect(selectedByRecordEnv).toEqual({
      kind: "selected",
      key: { environmentId: ENV_REMOTE, id: "shared-id" },
      entry: remoteEntry,
    });
  });

  it("reports ambiguity instead of guessing when recordId collides across environments without environmentId", () => {
    const localEntry = makeEntry(ENV_LOCAL, { id: "shared-id", text: "Local rule" });
    const remoteEntry = makeEntry(ENV_REMOTE, { id: "shared-id", text: "Remote rule" });

    const resolution = resolveMemoryLedgerSelection([remoteEntry, localEntry], {
      recordId: "shared-id",
    });
    expect(resolution).toEqual({
      kind: "ambiguous",
      recordId: "shared-id",
      candidates: [localEntry, remoteEntry],
    });
  });

  it("returns unresolved instead of settling provisional cached or partial matches while an allowed environment is incomplete", () => {
    const localEntry = makeEntry(ENV_LOCAL, { id: "rec-only-loaded-here", text: "Local rule" });
    const offlineEntry = makeEntry(ENV_OFFLINE, {
      id: "rec-only-loaded-here",
      text: "Offline rule",
    });

    // Cached match in an incomplete environment must not settle for qualified or unqualified lookups
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_LOCAL, recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [ENV_LOCAL],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: { environmentId: ENV_LOCAL, id: "rec-only-loaded-here" },
      recordId: "rec-only-loaded-here",
      incompleteEnvironmentIds: [ENV_LOCAL],
    });
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL],
          incompleteEnvironmentIds: [ENV_LOCAL],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: null,
      recordId: "rec-only-loaded-here",
      incompleteEnvironmentIds: [ENV_LOCAL],
    });

    // Cached match disappears when its environment finishes loading
    expect(
      resolveMemoryLedgerSelection(
        [],
        { environmentId: ENV_LOCAL, recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_LOCAL, id: "rec-only-loaded-here" },
      recordId: "rec-only-loaded-here",
      reason: "not_found",
    });
    expect(
      resolveMemoryLedgerSelection(
        [],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "rec-only-loaded-here",
      reason: "not_found",
    });

    // Qualified lookup on a complete environment still settles while another environment is incomplete
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_LOCAL, recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "selected",
      key: { environmentId: ENV_LOCAL, id: "rec-only-loaded-here" },
      entry: localEntry,
    });

    // Unqualified lookup with one complete match and another allowed incomplete environment waits as unresolved
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: null,
      recordId: "rec-only-loaded-here",
      incompleteEnvironmentIds: [ENV_OFFLINE],
    });

    // Provisional cached collision in an incomplete second environment also stays unresolved until load completes
    expect(
      resolveMemoryLedgerSelection(
        [localEntry, offlineEntry],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: null,
      recordId: "rec-only-loaded-here",
      incompleteEnvironmentIds: [ENV_OFFLINE],
    });

    // Second environment finishes loading without a collision -> transitions to selected
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "selected",
      key: { environmentId: ENV_LOCAL, id: "rec-only-loaded-here" },
      entry: localEntry,
    });

    // Second environment finishes loading with a collision -> transitions to ambiguous
    expect(
      resolveMemoryLedgerSelection(
        [offlineEntry, localEntry],
        { recordId: "rec-only-loaded-here" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_OFFLINE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "ambiguous",
      recordId: "rec-only-loaded-here",
      candidates: [localEntry, offlineEntry],
    });
  });

  it("deduplicates multiple revision snapshots for the same environmentId + record.id without false ambiguity", () => {
    const older = makeEntry(ENV_LOCAL, {
      id: "rec-1",
      revision: 1,
      updatedAt: "2026-11-26T10:00:00.000Z",
      text: "Older revision",
    });
    const newer = makeEntry(ENV_LOCAL, {
      id: "rec-1",
      revision: 2,
      updatedAt: "2026-11-27T10:00:00.000Z",
      text: "Newer revision",
    });

    const resolution = resolveMemoryLedgerSelection([older, newer], {
      recordId: "rec-1",
    });
    expect(resolution).toEqual({
      kind: "selected",
      key: { environmentId: ENV_LOCAL, id: "rec-1" },
      entry: newer,
    });
  });

  it("reports stale selection when the record disappears or its environment leaves scope", () => {
    const localEntry = makeEntry(ENV_LOCAL, { id: "shared-id" });
    const remoteEntry = makeEntry(ENV_REMOTE, { id: "shared-id" });

    expect(
      resolveMemoryLedgerSelection(
        [localEntry, remoteEntry],
        { environmentId: ENV_REMOTE, recordId: "shared-id" },
        { allowedEnvironmentIds: [ENV_LOCAL] },
      ),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_REMOTE, id: "shared-id" },
      recordId: "shared-id",
      reason: "environment_out_of_scope",
    });

    expect(
      resolveMemoryLedgerSelection([localEntry], {
        environmentId: ENV_REMOTE,
        recordId: "shared-id",
      }),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_REMOTE, id: "shared-id" },
      recordId: "shared-id",
      reason: "not_found",
    });

    expect(resolveMemoryLedgerSelection([localEntry], { recordId: "missing-id" })).toEqual({
      kind: "stale",
      key: null,
      recordId: "missing-id",
      reason: "not_found",
    });

    expect(resolveMemoryLedgerSelection([localEntry], {})).toEqual({ kind: "none" });
  });

  it("returns unresolved while an allowed environment that could contain the selection is incomplete and transitions after load", () => {
    const localEntry = makeEntry(ENV_LOCAL, { id: "rec-local" });
    const remoteEntry = makeEntry(ENV_REMOTE, { id: "rec-remote-1", text: "Remote rule" });

    // Qualified selection waiting on its own incomplete environment
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_REMOTE, recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [ENV_REMOTE],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: { environmentId: ENV_REMOTE, id: "rec-remote-1" },
      recordId: "rec-remote-1",
      incompleteEnvironmentIds: [ENV_REMOTE],
    });

    // Transitions to selected once the target environment finishes with the record
    expect(
      resolveMemoryLedgerSelection(
        [localEntry, remoteEntry],
        { environmentId: ENV_REMOTE, recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "selected",
      key: { environmentId: ENV_REMOTE, id: "rec-remote-1" },
      entry: remoteEntry,
    });

    // Transitions to stale/not_found once the target environment finishes without the record
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_REMOTE, recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_REMOTE, id: "rec-remote-1" },
      recordId: "rec-remote-1",
      reason: "not_found",
    });

    // Qualified selection on a complete environment is stale even if another environment is incomplete
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_LOCAL, recordId: "rec-missing" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [ENV_REMOTE],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_LOCAL, id: "rec-missing" },
      recordId: "rec-missing",
      reason: "not_found",
    });

    // Disallowed incomplete environment still reports environment_out_of_scope
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { environmentId: ENV_OFFLINE, recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL],
          incompleteEnvironmentIds: [ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_OFFLINE, id: "rec-remote-1" },
      recordId: "rec-remote-1",
      reason: "environment_out_of_scope",
    });

    // Unqualified zero-candidate selection waits while an allowed environment is incomplete
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [ENV_REMOTE, ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "unresolved",
      key: null,
      recordId: "rec-remote-1",
      incompleteEnvironmentIds: [ENV_REMOTE],
    });

    // Unqualified selection transitions to selected after load completes with the record
    expect(
      resolveMemoryLedgerSelection(
        [localEntry, remoteEntry],
        { recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "selected",
      key: { environmentId: ENV_REMOTE, id: "rec-remote-1" },
      entry: remoteEntry,
    });

    // Unqualified selection transitions to stale/not_found after load completes without the record
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL, ENV_REMOTE],
          incompleteEnvironmentIds: [],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "rec-remote-1",
      reason: "not_found",
    });

    // Unqualified zero-candidate selection does not wait on disallowed incomplete environments
    expect(
      resolveMemoryLedgerSelection(
        [localEntry],
        { recordId: "rec-remote-1" },
        {
          allowedEnvironmentIds: [ENV_LOCAL],
          incompleteEnvironmentIds: [ENV_OFFLINE],
        },
      ),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "rec-remote-1",
      reason: "not_found",
    });
  });

  it("never resolves a bare 8-hex lessonId through recordId selection", () => {
    const legacyId = simLegacyRecordKey(PROJECT_ALPHA, "b35889bc");
    const entry = makeEntry(ENV_LOCAL, {
      id: legacyId,
      lessonId: "b35889bc",
      projectId: PROJECT_ALPHA,
    });

    expect(
      resolveMemoryLedgerSelection([entry], {
        environmentId: ENV_LOCAL,
        recordId: "b35889bc",
      }),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_LOCAL, id: "b35889bc" },
      recordId: "b35889bc",
      reason: "not_found",
    });
  });
});

describe("distilled legacy ID resolution", () => {
  it("refuses to derive or resolve distilled legacy IDs without an authorized project identity", () => {
    const legacyId = simLegacyRecordKey(PROJECT_ALPHA, "b35889bc");
    const entry = makeEntry(ENV_LOCAL, {
      id: legacyId,
      lessonId: "b35889bc",
      projectId: PROJECT_ALPHA,
    });

    expect(
      deriveAuthorizedDistilledLegacyKey({
        distilledLessonId: "b35889bc",
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({ kind: "unauthorized", reason: "missing_project_identity" });

    expect(
      resolveDistilledLessonRecord([entry], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "b35889bc",
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({ kind: "unauthorized", reason: "missing_project_identity" });

    expect(
      resolveDistilledLessonRecord([entry], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "b35889bc",
        projectId: PROJECT_UNAUTHORIZED,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({ kind: "unauthorized", reason: "project_not_authorized" });

    expect(
      resolveDistilledLessonRecord([entry], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "   ",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({ kind: "invalid", reason: "invalid_lesson_id" });
  });

  it("isolates colliding 8-hex lesson IDs across projects and environments", () => {
    const alphaKey = simLegacyRecordKey(PROJECT_ALPHA, "b35889bc");
    const betaKey = simLegacyRecordKey(PROJECT_BETA, "b35889bc");
    const localAlpha = makeEntry(ENV_LOCAL, {
      id: alphaKey,
      lessonId: "b35889bc",
      projectId: PROJECT_ALPHA,
      text: "Alpha local rule",
    });
    const localBeta = makeEntry(ENV_LOCAL, {
      id: betaKey,
      lessonId: "b35889bc",
      projectId: PROJECT_BETA,
      text: "Beta local rule",
    });
    const remoteAlpha = makeEntry(ENV_REMOTE, {
      id: alphaKey,
      lessonId: "b35889bc",
      projectId: PROJECT_ALPHA,
      text: "Alpha remote rule",
    });
    const unrelatedGlobal = makeEntry(ENV_LOCAL, {
      id: "global-rec-1",
      lessonId: "b35889bc",
      scope: "global",
      text: "Unrelated global rule",
    });

    const entries = [localAlpha, localBeta, remoteAlpha, unrelatedGlobal];
    const authorized = [PROJECT_ALPHA, PROJECT_BETA];

    expect(
      resolveDistilledLessonRecord(entries, {
        environmentId: ENV_LOCAL,
        distilledLessonId: "  b35889bc  ",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: authorized,
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: alphaKey },
      entry: localAlpha,
      projectId: PROJECT_ALPHA,
      lessonId: "b35889bc",
      legacyRecordId: alphaKey,
    });

    expect(
      resolveDistilledLessonRecord(entries, {
        environmentId: ENV_REMOTE,
        distilledLessonId: "b35889bc",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: authorized,
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_REMOTE, id: alphaKey },
      entry: remoteAlpha,
      projectId: PROJECT_ALPHA,
      lessonId: "b35889bc",
      legacyRecordId: alphaKey,
    });

    expect(
      resolveDistilledLessonRecord(entries, {
        environmentId: ENV_LOCAL,
        distilledLessonId: "b35889bc",
        projectId: PROJECT_BETA,
        authorizedProjectIds: authorized,
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: betaKey },
      entry: localBeta,
      projectId: PROJECT_BETA,
      lessonId: "b35889bc",
      legacyRecordId: betaKey,
    });
  });

  it("resolves a promoted legacy record only for its originating authorized project and rejects digest collisions", () => {
    const alphaKey = simLegacyRecordKey(PROJECT_ALPHA, "18f08cf2");
    const promotedFromAlpha = makeEntry(ENV_LOCAL, {
      id: alphaKey,
      lessonId: "18f08cf2",
      scope: "global",
      text: "Promoted from alpha",
    });
    const collidingBetaRecord = makeEntry(ENV_LOCAL, {
      id: alphaKey,
      lessonId: "18f08cf2",
      scope: "project",
      projectId: PROJECT_BETA,
      text: "Synthetic collision owned by beta",
    });

    expect(
      resolveDistilledLessonRecord([promotedFromAlpha], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: alphaKey },
      entry: promotedFromAlpha,
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: alphaKey,
    });

    expect(
      resolveDistilledLessonRecord([promotedFromAlpha], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_BETA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "stale",
      projectId: PROJECT_BETA,
      lessonId: "18f08cf2",
      legacyRecordId: simLegacyRecordKey(PROJECT_BETA, "18f08cf2"),
      reason: "not_found",
    });

    expect(
      resolveDistilledLessonRecord([collidingBetaRecord], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "stale",
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: alphaKey,
      reason: "not_found",
    });
  });

  it("resolves a single superseding lineage head and flags non-linear duplicates as ambiguous", () => {
    const legacyKey = simLegacyRecordKey(PROJECT_ALPHA, "a1b2c3d4");
    const superseded = makeEntry(ENV_LOCAL, {
      id: legacyKey,
      lessonId: "a1b2c3d4",
      projectId: PROJECT_ALPHA,
      status: "superseded",
      revision: 1,
    });
    const successor = makeEntry(ENV_LOCAL, {
      id: "sim-successor-2",
      lessonId: "a1b2c3d4",
      projectId: PROJECT_ALPHA,
      status: "active",
      supersedesId: legacyKey,
      revision: 1,
    });

    expect(
      resolveDistilledLessonRecord([superseded, successor], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "a1b2c3d4",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: "sim-successor-2" },
      entry: successor,
      projectId: PROJECT_ALPHA,
      lessonId: "a1b2c3d4",
      legacyRecordId: legacyKey,
    });

    const duplicateA = makeEntry(ENV_LOCAL, {
      id: "sim-dup-a",
      lessonId: "a1b2c3d4",
      projectId: PROJECT_ALPHA,
      status: "active",
    });
    const duplicateB = makeEntry(ENV_LOCAL, {
      id: "sim-dup-b",
      lessonId: "a1b2c3d4",
      projectId: PROJECT_ALPHA,
      status: "active",
    });

    expect(
      resolveDistilledLessonRecord([duplicateB, duplicateA], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "a1b2c3d4",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "ambiguous",
      projectId: PROJECT_ALPHA,
      lessonId: "a1b2c3d4",
      legacyRecordId: legacyKey,
      candidates: [duplicateA, duplicateB],
    });
  });

  it("follows promoted global successor chains while preserving fork ambiguity and blocking unrelated or cross-project records", () => {
    const legacyKey = simLegacyRecordKey(PROJECT_ALPHA, "18f08cf2");
    const promotedOrigin = makeEntry(ENV_LOCAL, {
      id: legacyKey,
      lessonId: "18f08cf2",
      scope: "global",
      status: "superseded",
      revision: 1,
    });
    const globalSucc1 = makeEntry(ENV_LOCAL, {
      id: "global-succ-1",
      lessonId: "18f08cf2",
      scope: "global",
      status: "active",
      supersedesId: legacyKey,
      revision: 1,
    });

    // Single hop promoted global -> global successor resolves to successor
    expect(
      resolveDistilledLessonRecord([promotedOrigin, globalSucc1], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: "global-succ-1" },
      entry: globalSucc1,
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
    });

    // Multi-hop global supersession chain resolves to the latest head
    const supersededSucc1 = makeEntry(ENV_LOCAL, {
      id: "global-succ-1",
      lessonId: "18f08cf2",
      scope: "global",
      status: "superseded",
      supersedesId: legacyKey,
      revision: 2,
    });
    const globalSucc2 = makeEntry(ENV_LOCAL, {
      id: "global-succ-2",
      lessonId: "18f08cf2",
      scope: "global",
      status: "active",
      supersedesId: "global-succ-1",
      revision: 1,
    });
    expect(
      resolveDistilledLessonRecord([globalSucc2, promotedOrigin, supersededSucc1], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: "global-succ-2" },
      entry: globalSucc2,
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
    });

    // Forked global successors preserve ambiguity with deterministically sorted candidates
    const globalSuccA = makeEntry(ENV_LOCAL, {
      id: "global-succ-a",
      lessonId: "18f08cf2",
      scope: "global",
      status: "active",
      supersedesId: legacyKey,
      revision: 1,
    });
    const globalSuccB = makeEntry(ENV_LOCAL, {
      id: "global-succ-b",
      lessonId: "18f08cf2",
      scope: "global",
      status: "active",
      supersedesId: legacyKey,
      revision: 1,
    });
    const expectedForkCandidates = [promotedOrigin, globalSuccA, globalSuccB].sort((left, right) =>
      left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0,
    );
    expect(
      resolveDistilledLessonRecord([globalSuccB, promotedOrigin, globalSuccA], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "ambiguous",
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
      candidates: expectedForkCandidates,
    });

    // Unrelated global record with same lessonId and no supersedesId path is never matched or included
    const unrelatedGlobal = makeEntry(ENV_LOCAL, {
      id: "global-unrelated-9",
      lessonId: "18f08cf2",
      scope: "global",
      status: "active",
      revision: 1,
    });
    expect(
      resolveDistilledLessonRecord([unrelatedGlobal], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "stale",
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
      reason: "not_found",
    });
    expect(
      resolveDistilledLessonRecord([unrelatedGlobal, promotedOrigin, globalSucc1], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: "global-succ-1" },
      entry: globalSucc1,
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
    });

    // Cross-project record superseding the promoted origin is never followed
    const crossProjectSuccessor = makeEntry(ENV_LOCAL, {
      id: "beta-succ-1",
      lessonId: "18f08cf2",
      scope: "project",
      projectId: PROJECT_BETA,
      status: "active",
      supersedesId: legacyKey,
      revision: 1,
    });
    expect(
      resolveDistilledLessonRecord([promotedOrigin, crossProjectSuccessor], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "18f08cf2",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: legacyKey },
      entry: promotedOrigin,
      projectId: PROJECT_ALPHA,
      lessonId: "18f08cf2",
      legacyRecordId: legacyKey,
    });
  });

  it("indexes latest snapshots in one linear pass while preserving revision tie-breaking and project authorization", () => {
    const measureEnvReads = (count: number) => {
      let envReads = 0;
      const entries: SimMemoryEnvironmentRecord[] = [];
      for (let index = 0; index < count; index += 1) {
        const record = makeRecord({
          id: `rec-${index}`,
          lessonId: index === count - 1 ? "f00dbabe" : `lesson-${index}`,
          projectId: PROJECT_ALPHA,
        });
        const entry = {
          get environmentId() {
            envReads += 1;
            return ENV_LOCAL;
          },
          record,
        } as SimMemoryEnvironmentRecord;
        entries.push(entry);
      }
      const resolution = resolveDistilledLessonRecord(entries, {
        environmentId: ENV_LOCAL,
        distilledLessonId: "f00dbabe",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      });
      return { envReads, resolution };
    };

    const small = measureEnvReads(100);
    const doubled = measureEnvReads(200);
    expect(small.resolution.kind).toBe("resolved");
    expect(doubled.resolution.kind).toBe("resolved");
    expect(small.envReads).toBe(101);
    expect(doubled.envReads).toBe(201);

    // Latest snapshot tie-breaking must govern project authorization even if an older snapshot matched PROJECT_ALPHA
    const sharedId = simLegacyRecordKey(PROJECT_ALPHA, "deadbeef");
    const olderOwnedByAlpha = makeEntry(ENV_LOCAL, {
      id: sharedId,
      lessonId: "deadbeef",
      projectId: PROJECT_ALPHA,
      revision: 1,
      updatedAt: "2026-11-26T10:00:00.000Z",
    });
    const newerMovedToBeta = makeEntry(ENV_LOCAL, {
      id: sharedId,
      lessonId: "deadbeef",
      projectId: PROJECT_BETA,
      revision: 2,
      updatedAt: "2026-11-27T10:00:00.000Z",
    });
    expect(
      resolveDistilledLessonRecord([olderOwnedByAlpha, newerMovedToBeta], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "deadbeef",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA, PROJECT_BETA],
      }),
    ).toEqual({
      kind: "stale",
      projectId: PROJECT_ALPHA,
      lessonId: "deadbeef",
      legacyRecordId: sharedId,
      reason: "not_found",
    });

    // Equal revision tie-breaks by newer updatedAt timestamp
    const earlierSameRev = makeEntry(ENV_LOCAL, {
      id: "rec-tie",
      lessonId: "cafebabe",
      projectId: PROJECT_ALPHA,
      revision: 3,
      updatedAt: "2026-11-27T10:00:00.000Z",
      text: "Earlier snapshot",
    });
    const laterSameRev = makeEntry(ENV_LOCAL, {
      id: "rec-tie",
      lessonId: "cafebabe",
      projectId: PROJECT_ALPHA,
      revision: 3,
      updatedAt: "2026-11-27T11:00:00.000Z",
      text: "Later snapshot",
    });
    expect(
      resolveDistilledLessonRecord([earlierSameRev, laterSameRev], {
        environmentId: ENV_LOCAL,
        distilledLessonId: "cafebabe",
        projectId: PROJECT_ALPHA,
        authorizedProjectIds: [PROJECT_ALPHA],
      }),
    ).toEqual({
      kind: "resolved",
      key: { environmentId: ENV_LOCAL, id: "rec-tie" },
      entry: laterSameRev,
      projectId: PROJECT_ALPHA,
      lessonId: "cafebabe",
      legacyRecordId: simLegacyRecordKey(PROJECT_ALPHA, "cafebabe"),
    });
  });
});

describe("history navigation with TanStack Router", () => {
  type MemoryRouter = ReturnType<typeof createMemorySettingsRouter>;

  async function navigateToMemory(
    router: MemoryRouter,
    search: SimMemoryLedgerSearch | ((previous: SimMemoryLedgerSearch) => SimMemoryLedgerSearch),
  ) {
    // Route /settings/memory is registered in a later slice, so routeTree.gen.ts does not list it yet.
    const navigate = router.navigate as unknown as (options: {
      readonly to: string;
      readonly search:
        | SimMemoryLedgerSearch
        | ((previous: SimMemoryLedgerSearch) => SimMemoryLedgerSearch);
    }) => Promise<void>;
    await navigate({ to: "/settings/memory", search });
  }

  it("preserves parent scope, filters, and selection across back/forward and reload while dropping unknown params", async () => {
    const router = createMemorySettingsRouter();

    await router.navigate({
      to: "/settings/general",
      search: CHECKOUT_SCOPE,
    });

    await navigateToMemory(router, { domain: "testing", scope: "project" });
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "testing",
      scope: "project",
    });

    await navigateToMemory(router, (prev) =>
      buildMemoryLedgerRecordSearch({ environmentId: ENV_REMOTE, id: "rec-remote-1" }, prev, {
        domain: prev.domain,
        scope: prev.scope,
      }),
    );
    const selectedHref = router.state.location.href;
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-remote-1",
      domain: "testing",
      scope: "project",
    });

    await navigateToMemory(router, (prev) =>
      updateMemoryLedgerSearch(prev, {
        recordId: "rec-remote-2",
        status: "revised",
      }),
    );
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-remote-2",
      domain: "testing",
      scope: "project",
      status: "revised",
    });

    router.history.back();
    await router.load();
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-remote-1",
      domain: "testing",
      scope: "project",
    });

    router.history.back();
    await router.load();
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      domain: "testing",
      scope: "project",
    });

    router.history.forward();
    await router.load();
    expect(router.state.matches.at(-1)?.search).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-remote-1",
      domain: "testing",
      scope: "project",
    });

    const reloaded = createMemorySettingsRouter(
      `${selectedHref}&action=delete&unknown=evil&status=bogus&model=4089&problemGroup=true`,
    );
    await reloaded.load();
    expect(reloaded.state.redirect).not.toBeUndefined();
    await reloaded.navigate(reloaded.state.redirect!.options);
    const reloadedSearch = reloaded.state.matches.at(-1)?.search as Record<string, unknown>;
    expect(reloadedSearch).toEqual({
      ...CHECKOUT_SCOPE,
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-remote-1",
      domain: "testing",
      scope: "project",
    });
    expect("unknown" in reloadedSearch).toBe(false);
    expect("action" in reloadedSearch).toBe(false);
    expect("status" in reloadedSearch).toBe(false);
    expect("model" in reloadedSearch).toBe(false);
    expect("problemGroup" in reloadedSearch).toBe(false);
    expect(reloaded.state.location.href).not.toContain("unknown");
    expect(reloaded.state.location.href).not.toContain("action=delete");
    expect(reloaded.state.location.href).not.toContain("status=bogus");
    expect(reloaded.state.location.href).not.toContain("model=4089");
    expect(reloaded.state.location.href).not.toContain("problemGroup=true");
  });

  it("strips unknown parameters at the route boundary on reload while preserving parent scope and valid ledger params", async () => {
    const reloaded = createMemorySettingsRouter(
      `/settings/memory?project=${encodeURIComponent(CHECKOUT_SCOPE.project)}&machine=${encodeURIComponent(CHECKOUT_SCOPE.machine)}&checkout=${encodeURIComponent(CHECKOUT_SCOPE.checkout)}&unknown=evil&recordId=rec-1`,
    );
    await reloaded.load();
    expect(reloaded.state.redirect).not.toBeUndefined();
    await reloaded.navigate(reloaded.state.redirect!.options);
    const finalSearch = reloaded.state.matches.at(-1)?.search as Record<string, unknown>;
    expect(finalSearch).toEqual({
      ...CHECKOUT_SCOPE,
      recordId: "rec-1",
    });
    expect("unknown" in finalSearch).toBe(false);
    expect(reloaded.state.location.href).not.toContain("unknown");
  });

  it("strips constructor, prototype, and own __proto__ keys at the route boundary from both match and URL", async () => {
    const ctorProtoRouter = createMemorySettingsRouter(
      "/settings/memory?recordId=r&constructor=x&prototype=z",
    );
    await ctorProtoRouter.load();
    expect(ctorProtoRouter.state.redirect).not.toBeUndefined();
    await ctorProtoRouter.navigate(ctorProtoRouter.state.redirect!.options);
    const ctorProtoSearch = ctorProtoRouter.state.matches.at(-1)?.search as Record<string, unknown>;
    expect(ctorProtoSearch).toEqual({ recordId: "r" });
    expect(Object.keys(ctorProtoSearch)).toEqual(["recordId"]);
    expect(Object.hasOwn(ctorProtoSearch, "constructor")).toBe(false);
    expect(Object.hasOwn(ctorProtoSearch, "prototype")).toBe(false);
    expect(ctorProtoRouter.state.location.href).toBe("/settings/memory?recordId=r");

    const protoRouter = createMemorySettingsRouter("/settings/memory?recordId=r&__proto__=x");
    await protoRouter.load();
    expect(protoRouter.state.redirect).not.toBeUndefined();
    await protoRouter.navigate(protoRouter.state.redirect!.options);
    const protoSearch = protoRouter.state.matches.at(-1)?.search as Record<string, unknown>;
    expect(protoSearch).toEqual({ recordId: "r" });
    expect(Object.keys(protoSearch)).toEqual(["recordId"]);
    expect(Object.hasOwn(protoSearch, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(protoSearch)).toBe(Object.prototype);
    expect(protoRouter.state.location.href).toBe("/settings/memory?recordId=r");

    const combinedRouter = createMemorySettingsRouter(
      `/settings/memory?project=${encodeURIComponent(CHECKOUT_SCOPE.project)}&machine=${encodeURIComponent(CHECKOUT_SCOPE.machine)}&recordId=r&__proto__=x&constructor=y&prototype=z`,
    );
    await combinedRouter.load();
    expect(combinedRouter.state.redirect).not.toBeUndefined();
    await combinedRouter.navigate(combinedRouter.state.redirect!.options);
    const combinedSearch = combinedRouter.state.matches.at(-1)?.search as Record<string, unknown>;
    expect(combinedSearch).toEqual({
      project: CHECKOUT_SCOPE.project,
      machine: CHECKOUT_SCOPE.machine,
      recordId: "r",
    });
    expect(Object.hasOwn(combinedSearch, "__proto__")).toBe(false);
    expect(Object.hasOwn(combinedSearch, "constructor")).toBe(false);
    expect(Object.hasOwn(combinedSearch, "prototype")).toBe(false);
    expect(combinedRouter.state.location.href).not.toContain("__proto__");
    expect(combinedRouter.state.location.href).not.toContain("constructor");
    expect(combinedRouter.state.location.href).not.toContain("prototype");
  });

  it("normalizes and validates environmentId before parent-derived machine scope on reload while preserving explicit valid parent scope", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: remoteEnvId, label: "Remote" },
    ] as const;
    const overlengthEnv = "e".repeat(SIM_MEMORY_MAX_ID_LENGTH + 1);

    for (const isServer of [true, false]) {
      // Rejected C1 environmentId must not survive as parent-derived machine scope on initial load
      const c1Router = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=a%C2%85b&recordId=r&action=create",
        { isServer },
      );
      const c1Search = (c1Router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(c1Search).toEqual({});
      expect(Object.keys(c1Search)).toEqual([]);
      expect(c1Search.action).toBeUndefined();
      expect(c1Router.state.location.href).toBe("/settings/memory");
      expect(resolveSettingsScope(c1Search, [], environments)).toMatchObject({ kind: "all" });

      // Overlength environmentId must also clear parent-derived machine scope and action
      const overlengthRouter = await loadAndSettleMemorySettingsRouter(
        `/settings/memory?environmentId=${overlengthEnv}&recordId=r&action=create`,
        { isServer },
      );
      const overlengthSearch = (overlengthRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(overlengthSearch).toEqual({});
      expect(overlengthSearch.action).toBeUndefined();
      expect(overlengthRouter.state.location.href).toBe("/settings/memory");
      expect(resolveSettingsScope(overlengthSearch, [], environments)).toMatchObject({
        kind: "all",
      });

      // Padded valid environmentId without recordId must normalize both environmentId and parent-derived machine consistently
      const paddedRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=+remote+&action=create",
        { isServer },
      );
      const paddedSearch = (paddedRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(paddedSearch).toEqual({
        machine: "remote",
        environmentId: remoteEnvId,
        action: "create",
      });
      expect(paddedRouter.state.location.href).not.toContain("+remote+");
      expect(paddedRouter.state.location.href).not.toContain("%20");
      expect(paddedRouter.state.location.href).toContain("environmentId=remote");
      expect(paddedRouter.state.location.href).toContain("machine=remote");
      expect(paddedRouter.state.location.href).toContain("action=create");
      expect(resolveSettingsScope(paddedSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: remoteEnvId,
        environmentIds: [remoteEnvId],
      });

      // Reloading the normalized URL is stable without further redirect
      const settledPaddedRouter = createMemorySettingsRouter(paddedRouter.state.location.href, {
        isServer,
      });
      await settledPaddedRouter.load();
      expect(settledPaddedRouter.state.redirect).toBeUndefined();
      expect(settledPaddedRouter.state.matches.at(-1)?.search).toEqual(paddedSearch);
      expect(settledPaddedRouter.state.location.href).toBe(paddedRouter.state.location.href);

      // Padded valid environmentId with recordId normalizes to recordEnvironmentId without synthesizing machine scope
      const paddedRecordRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=+remote+&recordId=r&action=create",
        { isServer },
      );
      const paddedRecordSearch = (paddedRecordRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(paddedRecordSearch).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
        action: "create",
      });
      expect(paddedRecordRouter.state.location.href).not.toContain("+remote+");
      expect(paddedRecordRouter.state.location.href).not.toContain("%20");
      expect(paddedRecordRouter.state.location.href).not.toContain("machine=");
      expect(paddedRecordRouter.state.location.href).not.toContain("environmentId=");
      expect(paddedRecordRouter.state.location.href).toContain("recordEnvironmentId=remote");
      expect(paddedRecordRouter.state.location.href).toContain("recordId=r");
      expect(paddedRecordRouter.state.location.href).toContain("action=create");
      expect(resolveSettingsScope(paddedRecordSearch, [], environments)).toMatchObject({
        kind: "all",
      });

      const settledPaddedRecordRouter = createMemorySettingsRouter(
        paddedRecordRouter.state.location.href,
        { isServer },
      );
      await settledPaddedRecordRouter.load();
      expect(settledPaddedRecordRouter.state.redirect).toBeUndefined();
      expect(settledPaddedRecordRouter.state.matches.at(-1)?.search).toEqual(paddedRecordSearch);
      expect(settledPaddedRecordRouter.state.location.href).toBe(
        paddedRecordRouter.state.location.href,
      );

      // Explicitly supplied valid parent scope is preserved when environmentId is rejected or padded
      const explicitRejectedRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?machine=env-local&environmentId=a%C2%85b&recordId=r&action=create",
        { isServer },
      );
      const explicitRejectedSearch = (explicitRejectedRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(explicitRejectedSearch).toEqual({
        machine: "env-local",
      });
      expect(explicitRejectedSearch.action).toBeUndefined();
      expect(explicitRejectedRouter.state.location.href).toBe("/settings/memory?machine=env-local");
      expect(resolveSettingsScope(explicitRejectedSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: ENV_LOCAL,
        environmentIds: [ENV_LOCAL],
      });

      const explicitPaddedRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?machine=env-local&environmentId=+remote+&recordId=r",
        { isServer },
      );
      const explicitPaddedSearch = (explicitPaddedRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(explicitPaddedSearch).toEqual({
        machine: "env-local",
        environmentId: remoteEnvId,
        recordId: "r",
      });
      expect(explicitPaddedSearch.action).toBeUndefined();
      expect(explicitPaddedRouter.state.location.href).not.toContain("+remote+");
      expect(explicitPaddedRouter.state.location.href).toContain("machine=env-local");
      expect(explicitPaddedRouter.state.location.href).toContain("environmentId=remote");
      expect(resolveSettingsScope(explicitPaddedSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: ENV_LOCAL,
        environmentIds: [ENV_LOCAL],
      });

      // Explicit malformed machine stays unavailable and drops action=create in both server and browser modes
      for (const explicitMalformedUrl of [
        "/settings/memory?machine=+remote+&environmentId=+remote+&recordId=r&action=create",
        "/settings/memory?environmentId=+remote+&recordId=r&action=create&machine=+remote+",
      ]) {
        const explicitMalformedRouter = await loadAndSettleMemorySettingsRouter(
          explicitMalformedUrl,
          { isServer },
        );
        const explicitMalformedSearch = (explicitMalformedRouter.state.matches.at(-1)?.search ??
          {}) as SimMemoryLedgerSearch;
        expect(explicitMalformedSearch).toEqual({
          machine: " remote ",
          environmentId: remoteEnvId,
          recordId: "r",
        });
        expect(explicitMalformedSearch.action).toBeUndefined();
        expect(resolveSettingsScope(explicitMalformedSearch, [], environments)).toMatchObject({
          kind: "unavailable",
          reason: "environment-missing",
          environmentIds: [],
        });
      }

      const explicitProjectRouter = await loadAndSettleMemorySettingsRouter(
        `/settings/memory?project=${encodeURIComponent(CHECKOUT_SCOPE.project)}&environmentId=+remote+&recordId=r`,
        { isServer },
      );
      const explicitProjectSearch = (explicitProjectRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(explicitProjectSearch).toEqual({
        project: CHECKOUT_SCOPE.project,
        environmentId: remoteEnvId,
        recordId: "r",
      });
      expect(explicitProjectRouter.state.location.href).not.toContain("machine=");
    }

    const c1NavRouter = createMemorySettingsRouter();
    await navigateToMemory(c1NavRouter, {
      environmentId: "a\u0085b" as EnvironmentId,
      recordId: "r",
      action: "create",
    });
    expect(c1NavRouter.state.matches.at(-1)?.search).toEqual({});
    expect(c1NavRouter.state.location.href).toBe("/settings/memory");
  });

  it("clears dependent selection and create action when explicit environmentId is malformed, while preserving intentionally unqualified links", async () => {
    const soleLocalRecord = makeEntry(ENV_LOCAL, { id: "r", text: "Sole local record" });

    // Malformed explicit environmentId must not fall back to selecting the sole local record
    const malformedSelectionRouter = createMemorySettingsRouter(
      '/settings/memory?environmentId=["remote"]&recordId=r',
    );
    await malformedSelectionRouter.load();
    expect(malformedSelectionRouter.state.redirect).not.toBeUndefined();
    await malformedSelectionRouter.navigate(malformedSelectionRouter.state.redirect!.options);
    const malformedSelectionSearch = malformedSelectionRouter.state.matches.at(-1)?.search as
      | SimMemoryLedgerSearch
      | undefined;
    expect(malformedSelectionSearch).toEqual({});
    expect(malformedSelectionRouter.state.location.href).toBe("/settings/memory");
    expect(resolveMemoryLedgerSelection([soleLocalRecord], malformedSelectionSearch ?? {})).toEqual(
      { kind: "none" },
    );

    // Malformed explicit environmentId must also clear dependent create action
    const malformedCreateRouter = createMemorySettingsRouter(
      '/settings/memory?environmentId=["remote"]&scope=global&action=create',
    );
    await malformedCreateRouter.load();
    expect(malformedCreateRouter.state.redirect).not.toBeUndefined();
    await malformedCreateRouter.navigate(malformedCreateRouter.state.redirect!.options);
    const malformedCreateSearch = malformedCreateRouter.state.matches.at(-1)?.search as Record<
      string,
      unknown
    >;
    expect(malformedCreateSearch).toEqual({ scope: "global" });
    expect("environmentId" in malformedCreateSearch).toBe(false);
    expect("action" in malformedCreateSearch).toBe(false);
    expect(malformedCreateRouter.state.location.href).not.toContain("environmentId");
    expect(malformedCreateRouter.state.location.href).not.toContain("action=create");

    // Intentionally unqualified record link still resolves the sole local record
    const unqualifiedSelectionRouter = createMemorySettingsRouter("/settings/memory?recordId=r");
    await unqualifiedSelectionRouter.load();
    expect(unqualifiedSelectionRouter.state.redirect).toBeUndefined();
    const unqualifiedSelectionSearch = unqualifiedSelectionRouter.state.matches.at(-1)?.search as
      | SimMemoryLedgerSearch
      | undefined;
    expect(unqualifiedSelectionSearch).toEqual({ recordId: "r" });
    expect(
      resolveMemoryLedgerSelection([soleLocalRecord], unqualifiedSelectionSearch ?? {}),
    ).toEqual({
      kind: "selected",
      key: { environmentId: ENV_LOCAL, id: "r" },
      entry: soleLocalRecord,
    });

    // Intentionally unqualified create link still preserves action=create
    const unqualifiedCreateRouter = createMemorySettingsRouter(
      "/settings/memory?scope=global&action=create",
    );
    await unqualifiedCreateRouter.load();
    expect(unqualifiedCreateRouter.state.redirect).toBeUndefined();
    expect(unqualifiedCreateRouter.state.matches.at(-1)?.search).toEqual({
      scope: "global",
      action: "create",
    });
  });

  it("preserves unavailable state for an explicitly supplied parent machine on reload so a sole record on another machine cannot become selected", async () => {
    const soleLocalRecord = makeEntry(ENV_LOCAL, { id: "r", text: "Sole local record" });
    const environments = [{ environmentId: ENV_LOCAL, label: "Local" }] as const;

    // Explicit machine containing control char (tab) stays visible to parent scope resolver as unavailable
    const tabMachineRouter = createMemorySettingsRouter(
      "/settings/memory?machine=a%09b&recordId=r",
    );
    await tabMachineRouter.load();
    if (tabMachineRouter.state.redirect !== undefined) {
      await tabMachineRouter.navigate(tabMachineRouter.state.redirect.options);
    }
    const tabMachineSearch = (tabMachineRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(tabMachineSearch).toEqual({
      machine: "a\tb",
      recordId: "r",
    });
    expect(tabMachineRouter.state.location.href).toBe("/settings/memory?machine=a%09b&recordId=r");
    const tabMachineScope = resolveSettingsScope(tabMachineSearch, [], environments);
    expect(tabMachineScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleLocalRecord], tabMachineSearch, {
        allowedEnvironmentIds: tabMachineScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "r",
      reason: "not_found",
    });

    // Explicit machine containing C1 control char also stays unavailable instead of broadening to all
    const c1MachineRouter = createMemorySettingsRouter(
      "/settings/memory?machine=a%C2%85b&recordId=r",
    );
    await c1MachineRouter.load();
    if (c1MachineRouter.state.redirect !== undefined) {
      await c1MachineRouter.navigate(c1MachineRouter.state.redirect.options);
    }
    const c1MachineSearch = (c1MachineRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(c1MachineSearch).toEqual({
      machine: "a\u0085b",
      recordId: "r",
    });
    expect(c1MachineRouter.state.location.href).toBe(
      "/settings/memory?machine=a%C2%85b&recordId=r",
    );
    const c1MachineScope = resolveSettingsScope(c1MachineSearch, [], environments);
    expect(c1MachineScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleLocalRecord], c1MachineSearch, {
        allowedEnvironmentIds: c1MachineScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "r",
      reason: "not_found",
    });

    // Explicit unavailable parent machine still blocks selection even when environmentId names another machine
    const conflictingEnvRouter = createMemorySettingsRouter(
      "/settings/memory?machine=a%09b&environmentId=env-local&recordId=r",
    );
    await conflictingEnvRouter.load();
    if (conflictingEnvRouter.state.redirect !== undefined) {
      await conflictingEnvRouter.navigate(conflictingEnvRouter.state.redirect.options);
    }
    const conflictingEnvSearch = (conflictingEnvRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(conflictingEnvSearch).toEqual({
      machine: "a\tb",
      environmentId: ENV_LOCAL,
      recordId: "r",
    });
    expect(conflictingEnvRouter.state.location.href).toBe(
      "/settings/memory?machine=a%09b&environmentId=env-local&recordId=r",
    );
    const conflictingScope = resolveSettingsScope(conflictingEnvSearch, [], environments);
    expect(conflictingScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleLocalRecord], conflictingEnvSearch, {
        allowedEnvironmentIds: conflictingScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: { environmentId: ENV_LOCAL, id: "r" },
      recordId: "r",
      reason: "environment_out_of_scope",
    });

    // Dropped non-string/blank explicit machine clears dependent recordId rather than widening to all
    const malformedMachineRouter = createMemorySettingsRouter(
      '/settings/memory?machine=["remote"]&recordId=r&action=create',
    );
    await malformedMachineRouter.load();
    expect(malformedMachineRouter.state.redirect).not.toBeUndefined();
    await malformedMachineRouter.navigate(malformedMachineRouter.state.redirect!.options);
    const malformedMachineSearch = (malformedMachineRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(malformedMachineSearch).toEqual({});
    expect(malformedMachineRouter.state.location.href).toBe("/settings/memory");
    const malformedMachineScope = resolveSettingsScope(malformedMachineSearch, [], environments);
    expect(
      resolveMemoryLedgerSelection([soleLocalRecord], malformedMachineSearch, {
        allowedEnvironmentIds: malformedMachineScope.environmentIds,
      }),
    ).toEqual({ kind: "none" });
  });

  it("preserves explicit padded machine verbatim when equal to padded environmentId while normalizing parent-derived machine", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const soleRemoteRecord = makeEntry(remoteEnvId, { id: "r", text: "Sole remote record" });
    const environments = [{ environmentId: remoteEnvId, label: "Remote" }] as const;

    // Baseline: explicit padded machine alone is unavailable and selection is stale
    const baselineRouter = createMemorySettingsRouter(
      "/settings/memory?machine=+remote+&recordId=r",
    );
    await baselineRouter.load();
    if (baselineRouter.state.redirect !== undefined) {
      await baselineRouter.navigate(baselineRouter.state.redirect.options);
    }
    const baselineSearch = (baselineRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(baselineSearch).toEqual({ machine: " remote ", recordId: "r" });
    const baselineScope = resolveSettingsScope(baselineSearch, [], environments);
    expect(baselineScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleRemoteRecord], baselineSearch, {
        allowedEnvironmentIds: baselineScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: null,
      recordId: "r",
      reason: "not_found",
    });

    // Paired case 1: explicit padded machine + equal padded environmentId (machine first)
    const explicitEqualRouter = createMemorySettingsRouter(
      "/settings/memory?machine=+remote+&environmentId=+remote+&recordId=r&action=create",
    );
    await explicitEqualRouter.load();
    expect(explicitEqualRouter.state.redirect).not.toBeUndefined();
    await explicitEqualRouter.navigate(explicitEqualRouter.state.redirect!.options);
    const explicitEqualSearch = (explicitEqualRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(explicitEqualSearch).toEqual({
      machine: " remote ",
      environmentId: remoteEnvId,
      recordId: "r",
    });
    expect("action" in explicitEqualSearch).toBe(false);
    expect(Object.getOwnPropertySymbols(explicitEqualSearch)).toEqual([]);
    expect(explicitEqualRouter.state.location.href).not.toContain("machine=remote");
    expect(explicitEqualRouter.state.location.href).toContain("environmentId=remote");
    expect(explicitEqualRouter.state.location.href).not.toContain("action=create");
    const explicitEqualScope = resolveSettingsScope(explicitEqualSearch, [], environments);
    expect(explicitEqualScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleRemoteRecord], explicitEqualSearch, {
        allowedEnvironmentIds: explicitEqualScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: { environmentId: remoteEnvId, id: "r" },
      recordId: "r",
      reason: "environment_out_of_scope",
    });
    const settledExplicitRouter = createMemorySettingsRouter(
      explicitEqualRouter.state.location.href,
    );
    await settledExplicitRouter.load();
    expect(settledExplicitRouter.state.redirect).toBeUndefined();
    const reloadedExplicitSearch = (settledExplicitRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(reloadedExplicitSearch).toEqual(explicitEqualSearch);
    expect("action" in reloadedExplicitSearch).toBe(false);
    expect(settledExplicitRouter.state.location.href).not.toContain("action=create");

    // Paired case 1b: reversed query-param order (environmentId first, explicit machine last)
    const reversedExplicitRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=+remote+&recordId=r&action=create&machine=+remote+",
    );
    await reversedExplicitRouter.load();
    expect(reversedExplicitRouter.state.redirect).not.toBeUndefined();
    await reversedExplicitRouter.navigate(reversedExplicitRouter.state.redirect!.options);
    const reversedExplicitSearch = (reversedExplicitRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(reversedExplicitSearch).toEqual({
      machine: " remote ",
      environmentId: remoteEnvId,
      recordId: "r",
    });
    expect("action" in reversedExplicitSearch).toBe(false);
    expect(Object.getOwnPropertySymbols(reversedExplicitSearch)).toEqual([]);
    expect(reversedExplicitRouter.state.location.href).not.toContain("machine=remote");
    expect(reversedExplicitRouter.state.location.href).not.toContain("action=create");
    const reversedExplicitScope = resolveSettingsScope(reversedExplicitSearch, [], environments);
    expect(reversedExplicitScope).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });
    expect(
      resolveMemoryLedgerSelection([soleRemoteRecord], reversedExplicitSearch, {
        allowedEnvironmentIds: reversedExplicitScope.environmentIds,
      }),
    ).toEqual({
      kind: "stale",
      key: { environmentId: remoteEnvId, id: "r" },
      recordId: "r",
      reason: "environment_out_of_scope",
    });
    const settledReversedRouter = createMemorySettingsRouter(
      reversedExplicitRouter.state.location.href,
    );
    await settledReversedRouter.load();
    expect(settledReversedRouter.state.redirect).toBeUndefined();
    const reloadedReversedSearch = (settledReversedRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(reloadedReversedSearch).toEqual(reversedExplicitSearch);
    expect("action" in reloadedReversedSearch).toBe(false);
    expect(settledReversedRouter.state.location.href).not.toContain("action=create");

    // Paired case 1c: explicit padded machine without environmentId still clears action=create
    const explicitMalformedCreateOnlyRouter = createMemorySettingsRouter(
      "/settings/memory?machine=+remote+&action=create",
    );
    await explicitMalformedCreateOnlyRouter.load();
    expect(explicitMalformedCreateOnlyRouter.state.redirect).not.toBeUndefined();
    await explicitMalformedCreateOnlyRouter.navigate(
      explicitMalformedCreateOnlyRouter.state.redirect!.options,
    );
    const explicitMalformedCreateOnlySearch = (explicitMalformedCreateOnlyRouter.state.matches.at(
      -1,
    )?.search ?? {}) as SimMemoryLedgerSearch;
    expect(explicitMalformedCreateOnlySearch).toEqual({ machine: " remote " });
    expect("action" in explicitMalformedCreateOnlySearch).toBe(false);
    expect(explicitMalformedCreateOnlyRouter.state.location.href).not.toContain("action=create");
    const settledCreateOnlyRouter = createMemorySettingsRouter(
      explicitMalformedCreateOnlyRouter.state.location.href,
    );
    await settledCreateOnlyRouter.load();
    expect(settledCreateOnlyRouter.state.redirect).toBeUndefined();
    expect(settledCreateOnlyRouter.state.matches.at(-1)?.search).toEqual({ machine: " remote " });
    expect(settledCreateOnlyRouter.state.location.href).not.toContain("action=create");

    // Paired case 2: without explicit machine or recordId, parent-derived machine normalizes with environmentId
    const derivedRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=+remote+&action=create",
      { isServer: false },
    );
    await derivedRouter.load();
    const derivedSearch = (derivedRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(derivedSearch).toEqual({
      machine: "remote",
      environmentId: remoteEnvId,
      action: "create",
    });

    const derivedNavRouter = createMemorySettingsRouter();
    await navigateToMemory(derivedNavRouter, {
      environmentId: " remote " as EnvironmentId,
      action: "create",
    });
    expect(derivedNavRouter.state.matches.at(-1)?.search).toEqual(derivedSearch);
    expect(Object.getOwnPropertySymbols(derivedSearch)).toEqual([]);
    expect(derivedRouter.state.location.href).not.toContain("+remote+");
    expect(derivedRouter.state.location.href).not.toContain("%20");
    expect(derivedRouter.state.location.href).toContain("machine=remote");
    expect(derivedRouter.state.location.href).toContain("environmentId=remote");
    const derivedScope = resolveSettingsScope(derivedSearch, [], environments);
    expect(derivedScope).toMatchObject({
      kind: "environment",
      environmentId: remoteEnvId,
      environmentIds: [remoteEnvId],
    });
    const settledDerivedRouter = createMemorySettingsRouter(derivedRouter.state.location.href);
    await settledDerivedRouter.load();
    expect(settledDerivedRouter.state.redirect).toBeUndefined();
    expect(settledDerivedRouter.state.matches.at(-1)?.search).toEqual(derivedSearch);

    // Paired case 2b: with recordId and no explicit machine, legacy environmentId normalizes to recordEnvironmentId without synthesizing machine
    const recordDisambiguationRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=+remote+&recordId=r&action=create",
      { isServer: false },
    );
    await recordDisambiguationRouter.load();
    const recordDisambiguationSearch = (recordDisambiguationRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(recordDisambiguationSearch).toEqual({
      recordEnvironmentId: remoteEnvId,
      recordId: "r",
      action: "create",
    });
    const recordDisambiguationNavRouter = createMemorySettingsRouter();
    await navigateToMemory(recordDisambiguationNavRouter, {
      environmentId: " remote " as EnvironmentId,
      recordId: "r",
      action: "create",
    });
    expect(recordDisambiguationNavRouter.state.matches.at(-1)?.search).toEqual(
      recordDisambiguationSearch,
    );
    expect(recordDisambiguationRouter.state.location.href).not.toContain("+remote+");
    expect(recordDisambiguationRouter.state.location.href).not.toContain("%20");
    expect(recordDisambiguationRouter.state.location.href).not.toContain("machine=");
    expect(recordDisambiguationRouter.state.location.href).not.toContain("environmentId=");
    expect(recordDisambiguationRouter.state.location.href).toContain("recordEnvironmentId=remote");
    const recordDisambiguationScope = resolveSettingsScope(
      recordDisambiguationSearch,
      [],
      environments,
    );
    expect(recordDisambiguationScope).toMatchObject({
      kind: "all",
      environmentIds: [remoteEnvId],
    });
    expect(
      resolveMemoryLedgerSelection([soleRemoteRecord], recordDisambiguationSearch, {
        allowedEnvironmentIds: recordDisambiguationScope.environmentIds,
      }),
    ).toEqual({
      kind: "selected",
      key: { environmentId: remoteEnvId, id: "r" },
      entry: soleRemoteRecord,
    });
    const settledRecordDisambiguationRouter = createMemorySettingsRouter(
      recordDisambiguationRouter.state.location.href,
    );
    await settledRecordDisambiguationRouter.load();
    expect(settledRecordDisambiguationRouter.state.redirect).toBeUndefined();
    expect(settledRecordDisambiguationRouter.state.matches.at(-1)?.search).toEqual(
      recordDisambiguationSearch,
    );

    // Paired case 3: explicit C1-corrupted machine equal to C1 environmentId stays unavailable instead of widening to all
    const explicitC1EqualRouter = createMemorySettingsRouter(
      "/settings/memory?machine=a%C2%85b&environmentId=a%C2%85b&recordId=r&action=create",
    );
    await explicitC1EqualRouter.load();
    expect(explicitC1EqualRouter.state.redirect).not.toBeUndefined();
    await explicitC1EqualRouter.navigate(explicitC1EqualRouter.state.redirect!.options);
    const explicitC1EqualSearch = (explicitC1EqualRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(explicitC1EqualSearch).toEqual({ machine: "a\u0085b" });
    expect(explicitC1EqualRouter.state.location.href).toBe("/settings/memory?machine=a%C2%85b");
    expect(resolveSettingsScope(explicitC1EqualSearch, [], environments)).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });

    // Direct validation preserves explicit padded machine verbatim and clears action
    const directExplicit = validateMemoryLedgerSearch({
      machine: " remote ",
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    });
    expect(directExplicit).toEqual({
      machine: " remote ",
      environmentId: remoteEnvId,
      recordId: "r",
    });
    expect(directExplicit.action).toBeUndefined();
  });

  it("keeps generic settings route scope resolution unchanged (unavailable, never widening) and stays stateless across interleaved validations", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const environments = [{ environmentId: remoteEnvId, label: "Remote" }];

    // Generic /settings/general route must preserve raw derived machine so invalid/padded links stay unavailable
    const tabGeneralRouter = createMemorySettingsRouter("/settings/general?environmentId=a%09b");
    await tabGeneralRouter.load();
    if (tabGeneralRouter.state.redirect) {
      await tabGeneralRouter.navigate(tabGeneralRouter.state.redirect.options);
    }
    const tabGeneralSearch = (tabGeneralRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(tabGeneralSearch).toMatchObject({ machine: "a\tb" });
    expect(resolveSettingsScope(tabGeneralSearch, [], environments)).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });

    const paddedGeneralRouter = createMemorySettingsRouter(
      "/settings/general?environmentId=+remote+",
    );
    await paddedGeneralRouter.load();
    if (paddedGeneralRouter.state.redirect) {
      await paddedGeneralRouter.navigate(paddedGeneralRouter.state.redirect.options);
    }
    const paddedGeneralSearch = (paddedGeneralRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(paddedGeneralSearch).toMatchObject({ machine: " remote " });
    expect(resolveSettingsScope(paddedGeneralSearch, [], environments)).toMatchObject({
      kind: "unavailable",
      reason: "environment-missing",
      environmentIds: [],
    });

    // Interleaved parent validations never corrupt a pending navigation's derived machine
    const derivedParent = validateSettingsRouteSearch({ environmentId: "remote" });
    expect(derivedParent).toEqual({ machine: "remote" });
    expect(validateSettingsRouteSearch({ project: "other" })).toEqual({ project: "other" });
    const derivedChildFirst = validateMemoryLedgerSearch({
      ...derivedParent,
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    });
    const derivedChildSecond = validateMemoryLedgerSearch({
      ...derivedParent,
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    });
    expect(derivedChildFirst).toEqual({
      machine: "remote",
      environmentId: remoteEnvId,
      recordId: "r",
      action: "create",
    });
    expect(derivedChildSecond).toEqual(derivedChildFirst);

    // Distinct explicit malformed input immediately after parent derivation keeps explicit machine verbatim and clears action
    expect(validateSettingsRouteSearch({ environmentId: "remote" })).toEqual({
      machine: "remote",
    });
    const explicitAfterParentFirst = validateMemoryLedgerSearch({
      machine: " remote ",
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    });
    const explicitAfterParentSecond = validateMemoryLedgerSearch({
      machine: " remote ",
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    });
    expect(explicitAfterParentFirst).toEqual({
      machine: " remote ",
      environmentId: remoteEnvId,
      recordId: "r",
    });
    expect(explicitAfterParentFirst.action).toBeUndefined();
    expect(explicitAfterParentSecond).toEqual(explicitAfterParentFirst);

    // Generic programmatic settings search objects preserve base semantics: undefined derives verbatim, blank suppresses derivation
    expect(validateSettingsRouteSearch({ environmentId: "remote", machine: undefined })).toEqual({
      machine: "remote",
    });
    expect(validateSettingsRouteSearch({ environmentId: "remote", project: undefined })).toEqual({
      machine: "remote",
    });
    expect(validateSettingsRouteSearch({ environmentId: " remote ", machine: undefined })).toEqual({
      machine: " remote ",
    });
    expect(validateSettingsRouteSearch({ environmentId: "a\tb", machine: undefined })).toEqual({
      machine: "a\tb",
    });
    expect(validateSettingsRouteSearch({ environmentId: "a\u0085b", machine: undefined })).toEqual({
      machine: "a\u0085b",
    });
    expect(validateSettingsRouteSearch({ environmentId: "remote", machine: "" })).toEqual({});
    expect(validateSettingsRouteSearch({ environmentId: "remote", project: "" })).toEqual({});
  });

  it("normalizes /settings/memory search identically in browser mode (isServer: false) without touching generic settings routes", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const environments = [{ environmentId: remoteEnvId, label: "Remote" }];
    const soleRemoteRecord = makeEntry(remoteEnvId, { id: "r" });

    // Browser initial load with padded environmentId (no explicit machine or recordId) normalizes both environmentId and derived machine and preserves action=create
    const paddedBrowserRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=+remote+&action=create",
      { isServer: false },
    );
    await paddedBrowserRouter.load();
    const paddedBrowserSearch = (paddedBrowserRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(paddedBrowserSearch).toEqual({
      machine: "remote",
      environmentId: remoteEnvId,
      action: "create",
    });
    expect(Object.getOwnPropertySymbols(paddedBrowserSearch)).toEqual([]);
    expect(paddedBrowserRouter.state.location.href).not.toContain("+remote+");
    expect(paddedBrowserRouter.state.location.href).not.toContain("%20");
    expect(paddedBrowserRouter.state.location.href).toContain("machine=remote");
    expect(paddedBrowserRouter.state.location.href).toContain("environmentId=remote");
    expect(paddedBrowserRouter.state.location.href).toContain("action=create");
    const paddedScope = resolveSettingsScope(paddedBrowserSearch, [], environments);
    expect(paddedScope).toMatchObject({
      kind: "environment",
      environmentId: remoteEnvId,
      environmentIds: [remoteEnvId],
    });

    // Browser initial load with padded environmentId + recordId normalizes to recordEnvironmentId without synthesizing machine
    const paddedRecordBrowserRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=+remote+&recordId=r&action=create",
      { isServer: false },
    );
    await paddedRecordBrowserRouter.load();
    const paddedRecordBrowserSearch = (paddedRecordBrowserRouter.state.matches.at(-1)?.search ??
      {}) as SimMemoryLedgerSearch;
    expect(paddedRecordBrowserSearch).toEqual({
      recordEnvironmentId: remoteEnvId,
      recordId: "r",
      action: "create",
    });
    expect(Object.getOwnPropertySymbols(paddedRecordBrowserSearch)).toEqual([]);
    expect(paddedRecordBrowserRouter.state.location.href).not.toContain("+remote+");
    expect(paddedRecordBrowserRouter.state.location.href).not.toContain("%20");
    expect(paddedRecordBrowserRouter.state.location.href).not.toContain("machine=");
    expect(paddedRecordBrowserRouter.state.location.href).not.toContain("environmentId=");
    expect(paddedRecordBrowserRouter.state.location.href).toContain("recordEnvironmentId=remote");
    expect(paddedRecordBrowserRouter.state.location.href).toContain("recordId=r");
    expect(paddedRecordBrowserRouter.state.location.href).toContain("action=create");
    const paddedRecordScope = resolveSettingsScope(paddedRecordBrowserSearch, [], environments);
    expect(paddedRecordScope).toMatchObject({
      kind: "all",
      environmentIds: [remoteEnvId],
    });
    expect(
      resolveMemoryLedgerSelection([soleRemoteRecord], paddedRecordBrowserSearch, {
        allowedEnvironmentIds: paddedRecordScope.environmentIds,
      }),
    ).toEqual({
      kind: "selected",
      key: { environmentId: remoteEnvId, id: "r" },
      entry: soleRemoteRecord,
    });

    // Browser initial load with rejected C1 environmentId drops derived machine, recordId, and action
    const c1BrowserRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=a%C2%85b&recordId=r&action=create",
      { isServer: false },
    );
    await c1BrowserRouter.load();
    expect(c1BrowserRouter.state.matches.at(-1)?.search).toEqual({});
    expect(c1BrowserRouter.state.location.href).toBe("/settings/memory");

    // Browser initial load with rejected C1 environmentId still preserves valid filter parameters while clearing derived scope
    const c1FilterBrowserRouter = createMemorySettingsRouter(
      "/settings/memory?environmentId=a%C2%85b&domain=testing&recordId=r&action=create",
      { isServer: false },
    );
    await c1FilterBrowserRouter.load();
    expect(c1FilterBrowserRouter.state.matches.at(-1)?.search).toEqual({ domain: "testing" });
    expect(c1FilterBrowserRouter.state.location.href).toBe("/settings/memory?domain=testing");

    // Browser initial load with overlength environmentId drops derived machine, recordId, and action
    const overlengthEnv = "e".repeat(SIM_MEMORY_MAX_ID_LENGTH + 1);
    const overlengthBrowserRouter = createMemorySettingsRouter(
      `/settings/memory?environmentId=${overlengthEnv}&recordId=r&action=create`,
      { isServer: false },
    );
    await overlengthBrowserRouter.load();
    expect(overlengthBrowserRouter.state.matches.at(-1)?.search).toEqual({});
    expect(overlengthBrowserRouter.state.location.href).toBe("/settings/memory");

    // Browser initial load with explicit padded machine + padded environmentId (both param orders) preserves machine verbatim, keeps unavailable scope, and clears action
    for (const url of [
      "/settings/memory?machine=+remote+&environmentId=+remote+&recordId=r&action=create",
      "/settings/memory?environmentId=+remote+&recordId=r&action=create&machine=+remote+",
    ]) {
      const explicitBrowserRouter = createMemorySettingsRouter(url, { isServer: false });
      await explicitBrowserRouter.load();
      const explicitSearch = (explicitBrowserRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(explicitSearch).toEqual({
        machine: " remote ",
        environmentId: remoteEnvId,
        recordId: "r",
      });
      expect("action" in explicitSearch).toBe(false);
      expect(Object.getOwnPropertySymbols(explicitSearch)).toEqual([]);
      expect(explicitBrowserRouter.state.location.href).not.toContain("machine=remote");
      expect(explicitBrowserRouter.state.location.href).toContain("environmentId=remote");
      expect(explicitBrowserRouter.state.location.href).not.toContain("action=create");
      const explicitScope = resolveSettingsScope(explicitSearch, [], environments);
      expect(explicitScope).toMatchObject({
        kind: "unavailable",
        reason: "environment-missing",
        environmentIds: [],
      });
      expect(
        resolveMemoryLedgerSelection([soleRemoteRecord], explicitSearch, {
          allowedEnvironmentIds: explicitScope.environmentIds,
        }),
      ).toEqual({
        kind: "stale",
        key: { environmentId: remoteEnvId, id: "r" },
        recordId: "r",
        reason: "environment_out_of_scope",
      });

      // Reloading settled URL stays identical without further mutation
      const settledBrowserRouter = createMemorySettingsRouter(
        explicitBrowserRouter.state.location.href,
        { isServer: false },
      );
      await settledBrowserRouter.load();
      expect(settledBrowserRouter.state.matches.at(-1)?.search).toEqual(explicitSearch);
      expect(settledBrowserRouter.state.location.href).toBe(
        explicitBrowserRouter.state.location.href,
      );
    }

    // Browser initial load with explicit blank project strips recordId and action identically to SSR
    const blankProjectBrowserRouter = createMemorySettingsRouter(
      "/settings/memory?project=&environmentId=remote&recordId=r&action=create",
      { isServer: false },
    );
    await blankProjectBrowserRouter.load();
    expect(blankProjectBrowserRouter.state.matches.at(-1)?.search).toEqual({
      machine: "remote",
      environmentId: remoteEnvId,
    });
    expect(blankProjectBrowserRouter.state.location.href).not.toContain("recordId=");
    expect(blankProjectBrowserRouter.state.location.href).not.toContain("action=");
    expect(blankProjectBrowserRouter.state.location.href).not.toContain("project=");
  });

  it("never stringifies rejected non-string target params or restores action=create across server and browser initial loads", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const literalTrueEnvId = EnvironmentId.make("true");
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: remoteEnvId, label: "Remote" },
      { environmentId: literalTrueEnvId, label: "Literal True" },
    ] as const;

    const rejectedTargetUrls = [
      "/settings/memory?environmentId=true&action=create",
      "/settings/memory?project=true&action=create",
      "/settings/memory?checkout=123&action=create",
      '/settings/memory?environmentId=["a"]&action=create',
      "/settings/memory?machine=true&action=create",
    ] as const;

    for (const isServer of [false, true]) {
      for (const url of rejectedTargetUrls) {
        const router = await loadAndSettleMemorySettingsRouter(url, { isServer });
        const search = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
        expect(search).toEqual({});
        expect(search.action).toBeUndefined();
        expect(router.state.location.href).toBe("/settings/memory");
        expect(resolveSettingsScope(search, [], environments)).toMatchObject({ kind: "all" });

        const settledRouter = createMemorySettingsRouter(router.state.location.href, { isServer });
        await settledRouter.load();
        expect(settledRouter.state.redirect).toBeUndefined();
        expect(settledRouter.state.matches.at(-1)?.search).toEqual({});
      }

      // Rejected non-string project or checkout alongside valid environmentId keeps environmentId/machine but drops invalid key and action=create
      for (const url of [
        "/settings/memory?project=true&environmentId=remote&recordId=r&action=create",
        "/settings/memory?checkout=123&environmentId=+remote+&recordId=r&action=create",
      ]) {
        const router = await loadAndSettleMemorySettingsRouter(url, { isServer });
        const search = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
        expect(search).toEqual({
          machine: "remote",
          environmentId: remoteEnvId,
        });
        expect(search.action).toBeUndefined();
        expect(router.state.location.href).not.toContain("action=create");
        expect(resolveSettingsScope(search, [], environments)).toMatchObject({
          kind: "environment",
          environmentId: remoteEnvId,
          environmentIds: [remoteEnvId],
        });
      }

      // Explicitly JSON-quoted string "true" remains a valid string environmentId and preserves action=create
      const quotedStringRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=%22true%22&action=create",
        { isServer },
      );
      const quotedStringSearch = (quotedStringRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(quotedStringSearch).toEqual({
        machine: "true",
        environmentId: literalTrueEnvId,
        action: "create",
      });
      expect(resolveSettingsScope(quotedStringSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: literalTrueEnvId,
        environmentIds: [literalTrueEnvId],
      });

      const settledQuotedRouter = createMemorySettingsRouter(
        quotedStringRouter.state.location.href,
        { isServer },
      );
      await settledQuotedRouter.load();
      expect(settledQuotedRouter.state.redirect).toBeUndefined();
      expect(settledQuotedRouter.state.matches.at(-1)?.search).toEqual(quotedStringSearch);
    }
  });

  it("rejects ill-formed UTF-16 surrogate strings without throwing URIError across server and browser initial loads", async () => {
    const emojiEnvId = EnvironmentId.make("env-\uD83D\uDE80");
    const remoteEnvId = EnvironmentId.make("remote");
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: remoteEnvId, label: "Remote" },
      { environmentId: emojiEnvId, label: "Emoji" },
    ] as const;

    const illFormedTargetUrls = [
      "/settings/memory?environmentId=%22%5CuD800%22&action=create",
      "/settings/memory?environmentId=%22%5CuDC00%22&action=create",
      "/settings/memory?project=%22%5CuD800%22&action=create",
      "/settings/memory?machine=%22%5CuD800%22&action=create",
      "/settings/memory?checkout=%22%5CuD800%22&action=create",
      "/settings/memory?environmentId=%22%5CuD800%22&domain=%22%5CuDC00%22&model=%22%5CuD800%22&problemGroup=%22%5CuDC00%22&recordId=%22%5CuD800%22&action=create",
    ] as const;

    const illFormedFilterUrls = [
      "/settings/memory?domain=%22%5CuD800%22&action=create",
      "/settings/memory?model=%22%5CuDC00%22&action=create",
      "/settings/memory?problemGroup=%22%5CuD800%22&action=create",
      "/settings/memory?recordId=%22%5CuDC00%22&action=create",
    ] as const;

    const mixedFilterCases = [
      {
        url: "/settings/memory?environmentId=remote&domain=%22%5CuD800%22&model=%22%5CuDC00%22&problemGroup=%22%5CuD800%22&recordId=%22%5CuDC00%22",
        expectedSearch: {
          machine: "remote",
          environmentId: remoteEnvId,
        },
      },
      {
        url: "/settings/memory?environmentId=remote&recordId=%22%5CuDC00%22&action=create",
        expectedSearch: {
          machine: "remote",
          environmentId: remoteEnvId,
        },
      },
      {
        url: "/settings/memory?environmentId=+remote+&recordId=%22%5CuDC00%22&action=create",
        expectedSearch: {
          machine: "remote",
          environmentId: remoteEnvId,
        },
      },
      {
        url: "/settings/memory?machine=remote&recordId=%22%5CuDC00%22&action=create",
        expectedSearch: {
          machine: "remote",
        },
      },
      {
        url: "/settings/memory?environmentId=remote&recordId=rec-valid&domain=%22%5CuD800%22&action=create",
        expectedSearch: {
          recordEnvironmentId: remoteEnvId,
          recordId: "rec-valid",
        },
      },
    ] as const;

    for (const isServer of [true, false]) {
      for (const url of [...illFormedTargetUrls, ...illFormedFilterUrls]) {
        const router = await loadAndSettleMemorySettingsRouter(url, { isServer });
        expect(
          router.state.matches.every(
            (match) => match.status === "success" && match.error === undefined,
          ),
        ).toBe(true);
        const search = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
        expect(search).toEqual({});
        expect(search.action).toBeUndefined();
        expect(search.machine).toBeUndefined();
        expect(router.state.location.href).not.toContain("action=create");
        expect(router.state.location.href).toBe("/settings/memory");
        expect(resolveSettingsScope(search, [], environments)).toMatchObject({ kind: "all" });

        const settledRouter = createMemorySettingsRouter(router.state.location.href, { isServer });
        await settledRouter.load();
        expect(
          settledRouter.state.matches.every(
            (match) => match.status === "success" && match.error === undefined,
          ),
        ).toBe(true);
        expect(settledRouter.state.redirect).toBeUndefined();
        expect(settledRouter.state.matches.at(-1)?.search).toEqual({});
      }

      // Ill-formed filter/record params alongside a valid target drop cleanly and clear action=create while keeping valid target/recordId
      for (const testCase of mixedFilterCases) {
        const mixedFilterRouter = await loadAndSettleMemorySettingsRouter(testCase.url, {
          isServer,
        });
        expect(
          mixedFilterRouter.state.matches.every(
            (match) => match.status === "success" && match.error === undefined,
          ),
        ).toBe(true);
        const mixedSearch = (mixedFilterRouter.state.matches.at(-1)?.search ??
          {}) as SimMemoryLedgerSearch;
        expect(mixedSearch).toEqual(testCase.expectedSearch);
        expect(mixedSearch.action).toBeUndefined();
        expect(mixedFilterRouter.state.location.href).not.toContain("action=create");
        const settledUrl = new URL(mixedFilterRouter.state.location.href, "http://localhost");
        expect(settledUrl.pathname).toBe("/settings/memory");
        expect(Object.fromEntries(settledUrl.searchParams.entries())).toEqual(
          testCase.expectedSearch,
        );

        const settledMixedRouter = createMemorySettingsRouter(
          mixedFilterRouter.state.location.href,
          { isServer },
        );
        await settledMixedRouter.load();
        expect(
          settledMixedRouter.state.matches.every(
            (match) => match.status === "success" && match.error === undefined,
          ),
        ).toBe(true);
        expect(settledMixedRouter.state.redirect).toBeUndefined();
        expect(settledMixedRouter.state.matches.at(-1)?.search).toEqual(testCase.expectedSearch);
      }

      // Defense-in-depth: direct beforeLoad redirect helper must never throw URIError on ill-formed inputs
      const defenseHref = resolveMemoryLedgerBeforeLoadRedirect({
        searchStr: "?machine=%22%5CuD800%22&environmentId=remote&action=create",
        search: {
          machine: "\uD800",
          environmentId: remoteEnvId,
          action: "create",
        },
      });
      expect(defenseHref).toBe("/settings/memory?environmentId=remote");

      // Defense-in-depth: rejected filter/recordId in searchStr must prevent restoring action=create
      const rejectedRecordNoMachineHref = resolveMemoryLedgerBeforeLoadRedirect({
        searchStr: "?environmentId=+remote+&recordId=%22%5CuDC00%22&action=create",
        search: {
          machine: " remote ",
          environmentId: remoteEnvId,
        },
      });
      expect(rejectedRecordNoMachineHref).toBe(
        "/settings/memory?machine=remote&environmentId=remote",
      );

      const rejectedFilterExplicitMachineHref = resolveMemoryLedgerBeforeLoadRedirect({
        searchStr: "?machine=remote&domain=%22%5CuD800%22&recordId=rec-valid&action=create",
        search: {
          machine: "remote",
          recordId: "rec-valid",
          action: "create",
        },
      });
      expect(rejectedFilterExplicitMachineHref).toBe(
        "/settings/memory?machine=remote&recordId=rec-valid",
      );

      // Positive control: padded valid target + valid recordId normalizes to recordEnvironmentId and preserves action=create without synthesizing machine
      const paddedValidRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=+remote+&recordId=r&action=create",
        { isServer },
      );
      const paddedValidSearch = (paddedValidRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(paddedValidSearch).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
        action: "create",
      });
      expect(paddedValidRouter.state.location.href).not.toContain("machine=");
      expect(paddedValidRouter.state.location.href).not.toContain("environmentId=");
      const paddedValidUrl = new URL(paddedValidRouter.state.location.href, "http://localhost");
      expect(paddedValidUrl.pathname).toBe("/settings/memory");
      expect(Object.fromEntries(paddedValidUrl.searchParams.entries())).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
        action: "create",
      });
      const settledPaddedValidRouter = createMemorySettingsRouter(
        paddedValidRouter.state.location.href,
        { isServer },
      );
      await settledPaddedValidRouter.load();
      expect(settledPaddedValidRouter.state.redirect).toBeUndefined();
      expect(settledPaddedValidRouter.state.matches.at(-1)?.search).toEqual(paddedValidSearch);

      // Positive control: valid UTF-16 surrogate pair (emoji) passes validation and encodes cleanly
      const emojiRouter = await loadAndSettleMemorySettingsRouter(
        `/settings/memory?environmentId=${encodeURIComponent("env-\uD83D\uDE80")}&domain=${encodeURIComponent("ops-\uD83D\uDE80")}&action=create`,
        { isServer },
      );
      expect(
        emojiRouter.state.matches.every(
          (match) => match.status === "success" && match.error === undefined,
        ),
      ).toBe(true);
      const emojiSearch = (emojiRouter.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(emojiSearch).toEqual({
        machine: "env-\uD83D\uDE80",
        environmentId: emojiEnvId,
        domain: "ops-\uD83D\uDE80",
        action: "create",
      });
      expect(resolveSettingsScope(emojiSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: emojiEnvId,
        environmentIds: [emojiEnvId],
      });

      const settledEmojiRouter = createMemorySettingsRouter(emojiRouter.state.location.href, {
        isServer,
      });
      await settledEmojiRouter.load();
      expect(settledEmojiRouter.state.redirect).toBeUndefined();
      expect(settledEmojiRouter.state.matches.at(-1)?.search).toEqual(emojiSearch);
    }
  });

  it("isolates derived-machine provenance per search object across interleaved calls without leaking to explicit objects", () => {
    const objA: Record<string, unknown> = {
      environmentId: "a\tb",
      action: "create",
    };
    const objB: Record<string, unknown> = {
      environmentId: " remote ",
      action: "create",
    };
    const explicitTabObj: Record<string, unknown> = {
      environmentId: "a\tb",
      machine: "a\tb",
      action: "create",
    };
    const explicitPaddedObj: Record<string, unknown> = {
      environmentId: " remote ",
      machine: " remote ",
      action: "create",
    };
    const recordScopedObj: Record<string, unknown> = {
      environmentId: " remote ",
      recordId: "r",
      action: "create",
    };

    const parentA = validateSettingsRouteSearch(objA);
    const parentB = validateSettingsRouteSearch(objB);
    const parentExplicitTab = validateSettingsRouteSearch(explicitTabObj);
    const parentRecordScoped = validateSettingsRouteSearch(recordScopedObj);

    expect(parentA).toEqual({ machine: "a\tb" });
    expect(parentB).toEqual({ machine: " remote " });
    expect(parentExplicitTab).toEqual({ machine: "a\tb" });
    expect(parentRecordScoped).toEqual({ machine: " remote " });
    expect(Object.getOwnPropertySymbols(parentA)).toEqual([]);
    expect(Object.getOwnPropertySymbols(parentB)).toEqual([]);

    Object.assign(objA, parentA);
    Object.assign(objB, parentB);
    Object.assign(explicitTabObj, parentExplicitTab);
    Object.assign(recordScopedObj, parentRecordScoped);

    // Interleaved validation must preserve per-object provenance and stay idempotent on repeated reads
    expect(validateMemoryLedgerSearch(objA)).toEqual({
      machine: undefined,
      environmentId: undefined,
      action: undefined,
    });
    expect(validateMemoryLedgerSearch(objA)).toEqual({
      machine: undefined,
      environmentId: undefined,
      action: undefined,
    });
    expect(validateMemoryLedgerSearch(objB)).toEqual({
      machine: "remote",
      environmentId: EnvironmentId.make("remote"),
      action: "create",
    });
    expect(validateMemoryLedgerSearch(recordScopedObj)).toEqual({
      machine: undefined,
      environmentId: undefined,
      recordEnvironmentId: EnvironmentId.make("remote"),
      recordId: "r",
      action: "create",
    });

    // Explicit objects with identical property values must never inherit derived provenance
    expect(validateMemoryLedgerSearch(explicitTabObj)).toEqual({
      machine: "a\tb",
      environmentId: undefined,
      action: undefined,
    });
    expect(validateMemoryLedgerSearch(explicitPaddedObj)).toEqual({
      machine: " remote ",
      environmentId: EnvironmentId.make("remote"),
      action: undefined,
    });

    // Reusing an object with an explicit machine clears prior derived provenance
    validateSettingsRouteSearch(objA);
    expect(validateMemoryLedgerSearch(objA)).toEqual({
      machine: "a\tb",
      environmentId: undefined,
      action: undefined,
    });
  });

  it("keeps generic settings environmentId derivation while normalizing legacy /settings/memory record deep links to recordEnvironmentId across server and browser loads", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: remoteEnvId, label: "Remote" },
    ] as const;
    const localRecord = makeEntry(ENV_LOCAL, { id: "r", text: "Local r" });
    const remoteRecord = makeEntry(remoteEnvId, { id: "r", text: "Remote r" });

    for (const isServer of [false, true]) {
      // (a) Generic settings route retains machine derivation even when recordId is present
      const generalRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/general?environmentId=remote&recordId=r",
        { isServer },
      );
      expect(generalRouter.state.redirect).toBeUndefined();
      const generalSearch = (generalRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(generalSearch).toMatchObject({ machine: "remote" });
      expect(resolveSettingsScope(generalSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: remoteEnvId,
        environmentIds: [remoteEnvId],
      });

      // (b) Legacy /settings/memory?environmentId=remote&recordId=r settles in 1 redirect to recordEnvironmentId
      let memoryRouter = createMemorySettingsRouter(
        "/settings/memory?environmentId=remote&recordId=r",
        { isServer },
      );
      await memoryRouter.load();
      const redirectHref = memoryRouter.state.redirect?.options.href;
      expect(typeof redirectHref).toBe("string");
      const redirectUrl = new URL(redirectHref!, "http://localhost");
      expect(redirectUrl.pathname).toBe("/settings/memory");
      expect(Object.fromEntries(redirectUrl.searchParams.entries())).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      if (isServer) {
        memoryRouter = createMemorySettingsRouter(redirectHref!, {
          isServer,
        });
        await memoryRouter.load();
        expect(memoryRouter.state.redirect).toBeUndefined();
      }
      const settledMemoryUrl = new URL(memoryRouter.state.location.href, "http://localhost");
      expect(settledMemoryUrl.pathname).toBe("/settings/memory");
      expect(Object.fromEntries(settledMemoryUrl.searchParams.entries())).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      expect(memoryRouter.state.location.href).not.toContain("machine=");
      expect(memoryRouter.state.location.href).not.toContain("environmentId=");
      const settingsMatchSearch = (memoryRouter.state.matches.find(
        (match) => (match.routeId as string) === "/settings",
      )?.search ?? {}) as SimMemoryLedgerSearch;
      expect(extractMemoryLedgerScopeSearch(settingsMatchSearch)).toEqual({});
      expect(validateSettingsRouteSearch({ ...settingsMatchSearch })).toEqual({});
      expect(resolveSettingsScope(settingsMatchSearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, remoteEnvId],
      });
      const leafSearch = (memoryRouter.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(leafSearch).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      const leafScope = resolveSettingsScope(leafSearch, [], environments);
      expect(leafScope).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, remoteEnvId],
      });
      expect(
        resolveMemoryLedgerSelection([localRecord, remoteRecord], leafSearch, {
          allowedEnvironmentIds: leafScope.environmentIds,
        }),
      ).toEqual({
        kind: "selected",
        key: { environmentId: remoteEnvId, id: "r" },
        entry: remoteRecord,
      });

      const reloaded = createMemorySettingsRouter(memoryRouter.state.location.href, { isServer });
      await reloaded.load();
      expect(reloaded.state.redirect).toBeUndefined();
      expect(reloaded.state.location.href).toBe(memoryRouter.state.location.href);
      const reloadedSettingsSearch = (reloaded.state.matches.find(
        (match) => (match.routeId as string) === "/settings",
      )?.search ?? {}) as SimMemoryLedgerSearch;
      expect(extractMemoryLedgerScopeSearch(reloadedSettingsSearch)).toEqual({});
      expect(validateSettingsRouteSearch({ ...reloadedSettingsSearch })).toEqual({});
      expect(reloaded.state.matches.at(-1)?.search).toEqual(leafSearch);

      await navigateToMemory(memoryRouter, (prev) => clearMemoryLedgerSelection(prev));
      expect(memoryRouter.state.location.href).toBe("/settings/memory");
      expect(memoryRouter.state.matches.at(-1)?.search).toEqual({});
      expect(
        resolveSettingsScope(
          (memoryRouter.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, remoteEnvId],
      });

      // (c) Malformed recordEnvironmentId drops recordId and action=create
      const malformedRecordEnvRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?recordEnvironmentId=a%C2%85b&recordId=r&action=create",
        { isServer },
      );
      expect(malformedRecordEnvRouter.state.location.href).toBe("/settings/memory");
      expect(malformedRecordEnvRouter.state.matches.at(-1)?.search).toEqual({});

      const scopedMalformedRecordEnvRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?machine=env-local&recordEnvironmentId=a%C2%85b&recordId=r&action=create",
        { isServer },
      );
      expect(scopedMalformedRecordEnvRouter.state.location.href).toBe(
        "/settings/memory?machine=env-local",
      );
      expect(scopedMalformedRecordEnvRouter.state.matches.at(-1)?.search).toEqual({
        machine: "env-local",
      });

      // (d) Orphan recordEnvironmentId without recordId drops cleanly
      const orphanRecordEnvRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?recordEnvironmentId=remote&domain=testing",
        { isServer },
      );
      expect(orphanRecordEnvRouter.state.location.href).toBe("/settings/memory?domain=testing");
      expect(orphanRecordEnvRouter.state.matches.at(-1)?.search).toEqual({
        domain: "testing",
      });

      // (e) Padded environmentId + recordId + action=create normalizes to recordEnvironmentId with kind: "all" and zero reload redirects
      const paddedRouter = await loadAndSettleMemorySettingsRouter(
        "/settings/memory?environmentId=+remote+&recordId=r&action=create",
        { isServer },
      );
      const paddedUrl = new URL(paddedRouter.state.location.href, "http://localhost");
      expect(paddedUrl.pathname).toBe("/settings/memory");
      expect(Object.fromEntries(paddedUrl.searchParams.entries())).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
        action: "create",
      });
      expect(paddedRouter.state.matches.at(-1)?.search).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
        action: "create",
      });
      expect(
        resolveSettingsScope(
          (paddedRouter.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, remoteEnvId],
      });
      const reloadedPadded = createMemorySettingsRouter(paddedRouter.state.location.href, {
        isServer,
      });
      await reloadedPadded.load();
      expect(reloadedPadded.state.redirect).toBeUndefined();
      expect(reloadedPadded.state.location.href).toBe(paddedRouter.state.location.href);

      // (f) Active router previously scoped to an explicit machine clears inherited scope when navigating to a legacy record deep link
      const activeScopedRouter = createMemorySettingsRouter("/settings/general?machine=env-local", {
        isServer,
      });
      await activeScopedRouter.load();
      await navigateToMemory(activeScopedRouter, {
        environmentId: remoteEnvId,
        recordId: "r",
      });
      const activeLegacySearch = (activeScopedRouter.state.matches.at(-1)?.search ??
        {}) as SimMemoryLedgerSearch;
      expect(activeLegacySearch).toEqual({
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      expect(activeScopedRouter.state.location.href).not.toContain("machine=");
      expect(activeScopedRouter.state.location.href).not.toContain("environmentId=");
      expect(resolveSettingsScope(activeLegacySearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, remoteEnvId],
      });
    }
  });

  it("deep-links an environment record without synthesizing machine scope and clears environment filters cleanly when switching to all environments", async () => {
    const router = createMemorySettingsRouter();
    await navigateToMemory(router, {
      environmentId: ENV_REMOTE,
      recordId: "rec-deep-1",
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-deep-1",
    });
    const deepLinkUrl = new URL(router.state.location.href, "http://localhost");
    expect(deepLinkUrl.pathname).toBe("/settings/memory");
    expect(Object.fromEntries(deepLinkUrl.searchParams.entries())).toEqual({
      recordEnvironmentId: ENV_REMOTE,
      recordId: "rec-deep-1",
    });
    expect(router.state.location.href).not.toContain("machine=");
    expect(router.state.location.href).not.toContain("environmentId=");

    await navigateToMemory(router, {
      environmentId: ENV_REMOTE,
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      machine: "env-remote",
      environmentId: ENV_REMOTE,
    });

    await router.navigate({
      from: "/settings",
      to: router.state.location.pathname,
      search: () => ({ project: undefined, machine: undefined, checkout: undefined }),
    });
    expect(router.state.matches.at(-1)?.search).toEqual({});
  });

  it("preserves all-environments scope across opening and closing a record via buildMemoryLedgerRecordSearch and clearMemoryLedgerSelection", async () => {
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: ENV_REMOTE, label: "Remote" },
    ] as const;

    for (const isServer of [false, true]) {
      const router = createMemorySettingsRouter("/settings/memory", { isServer });
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe("/settings/memory");
      expect(router.state.matches.at(-1)?.search).toEqual({});
      expect(
        resolveSettingsScope(
          (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) =>
        buildMemoryLedgerRecordSearch({ environmentId: ENV_REMOTE, id: "rec-remote-1" }, prev),
      );
      const openSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe(
        "/settings/memory?recordEnvironmentId=env-remote&recordId=rec-remote-1",
      );
      expect(router.state.location.href).not.toContain("machine=");
      expect(router.state.location.href).not.toContain("environmentId=");
      expect(openSearch).toEqual({
        recordEnvironmentId: ENV_REMOTE,
        recordId: "rec-remote-1",
      });
      const openSettingsSearch = (router.state.matches.find(
        (match) => (match.routeId as string) === "/settings",
      )?.search ?? {}) as SimMemoryLedgerSearch;
      expect(extractMemoryLedgerScopeSearch(openSettingsSearch)).toEqual({});
      expect(validateSettingsRouteSearch({ ...openSettingsSearch })).toEqual({});
      expect(resolveSettingsScope(openSearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      const reloadedOpen = createMemorySettingsRouter(router.state.location.href, { isServer });
      await reloadedOpen.load();
      expect(reloadedOpen.state.redirect).toBeUndefined();
      expect(reloadedOpen.state.location.href).toBe(router.state.location.href);
      expect(reloadedOpen.state.matches.at(-1)?.search).toEqual(openSearch);
      expect(
        resolveSettingsScope(
          (reloadedOpen.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) => clearMemoryLedgerSelection(prev));
      const closedSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe("/settings/memory");
      expect(closedSearch).toEqual({});
      expect(resolveSettingsScope(closedSearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      const reloadedClosed = createMemorySettingsRouter(router.state.location.href, { isServer });
      await reloadedClosed.load();
      expect(reloadedClosed.state.redirect).toBeUndefined();
      expect(reloadedClosed.state.location.href).toBe("/settings/memory");
      expect(reloadedClosed.state.matches.at(-1)?.search).toEqual({});
      expect(
        resolveSettingsScope(
          (reloadedClosed.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });
    }
  });

  it("preserves explicit machine scope across opening and closing a record via buildMemoryLedgerRecordSearch and clearMemoryLedgerSelection", async () => {
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: ENV_REMOTE, label: "Remote" },
    ] as const;

    for (const isServer of [false, true]) {
      const router = createMemorySettingsRouter("/settings/memory?machine=env-remote", {
        isServer,
      });
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe("/settings/memory?machine=env-remote");
      expect(router.state.matches.at(-1)?.search).toEqual({ machine: "env-remote" });
      expect(
        resolveSettingsScope(
          (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "environment",
        environmentId: ENV_REMOTE,
        environmentIds: [ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) =>
        buildMemoryLedgerRecordSearch({ environmentId: ENV_REMOTE, id: "rec-remote-1" }, prev),
      );
      const openSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe(
        "/settings/memory?machine=env-remote&recordEnvironmentId=env-remote&recordId=rec-remote-1",
      );
      expect(openSearch).toEqual({
        machine: "env-remote",
        recordEnvironmentId: ENV_REMOTE,
        recordId: "rec-remote-1",
      });
      expect(resolveSettingsScope(openSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: ENV_REMOTE,
        environmentIds: [ENV_REMOTE],
      });

      const reloadedOpen = createMemorySettingsRouter(router.state.location.href, { isServer });
      await reloadedOpen.load();
      expect(reloadedOpen.state.redirect).toBeUndefined();
      expect(reloadedOpen.state.location.href).toBe(router.state.location.href);
      expect(reloadedOpen.state.matches.at(-1)?.search).toEqual(openSearch);
      expect(
        resolveSettingsScope(
          (reloadedOpen.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "environment",
        environmentId: ENV_REMOTE,
        environmentIds: [ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) => clearMemoryLedgerSelection(prev));
      const closedSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe("/settings/memory?machine=env-remote");
      expect(closedSearch).toEqual({ machine: "env-remote" });
      expect(resolveSettingsScope(closedSearch, [], environments)).toMatchObject({
        kind: "environment",
        environmentId: ENV_REMOTE,
        environmentIds: [ENV_REMOTE],
      });

      const reloadedClosed = createMemorySettingsRouter(router.state.location.href, { isServer });
      await reloadedClosed.load();
      expect(reloadedClosed.state.redirect).toBeUndefined();
      expect(reloadedClosed.state.location.href).toBe("/settings/memory?machine=env-remote");
      expect(reloadedClosed.state.matches.at(-1)?.search).toEqual({ machine: "env-remote" });
      expect(
        resolveSettingsScope(
          (reloadedClosed.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "environment",
        environmentId: ENV_REMOTE,
        environmentIds: [ENV_REMOTE],
      });
    }
  });

  it("preserves all-environments scope across opening and closing a record when wider search objects are passed as filters", async () => {
    const environments = [
      { environmentId: ENV_LOCAL, label: "Local" },
      { environmentId: ENV_REMOTE, label: "Remote" },
    ] as const;

    for (const isServer of [false, true]) {
      const router = createMemorySettingsRouter("/settings/memory?domain=review&status=active", {
        isServer,
      });
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe("/settings/memory?domain=review&status=active");
      expect(
        resolveSettingsScope(
          (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch,
          [],
          environments,
        ),
      ).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) =>
        buildMemoryLedgerRecordSearch({ environmentId: ENV_REMOTE, id: "rec-remote-1" }, prev, {
          ...prev,
          project: PROJECT_ALPHA,
          machine: "env-remote",
          checkout: "/repo/wt",
          environmentId: ENV_REMOTE,
          recordEnvironmentId: ENV_LOCAL,
          recordId: "stale-rec",
          action: "create",
        } as SimMemoryLedgerSearch),
      );
      const openSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe(
        "/settings/memory?recordEnvironmentId=env-remote&recordId=rec-remote-1&domain=review&status=active",
      );
      expect(router.state.location.href).not.toContain("machine=");
      expect(router.state.location.href).not.toContain("environmentId=");
      expect(router.state.location.href).not.toContain("project=");
      expect(router.state.location.href).not.toContain("checkout=");
      expect(openSearch).toEqual({
        recordEnvironmentId: ENV_REMOTE,
        recordId: "rec-remote-1",
        domain: "review",
        status: "active",
      });
      expect(resolveSettingsScope(openSearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });

      await navigateToMemory(router, (prev) => clearMemoryLedgerSelection(prev));
      const closedSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(router.state.location.href).toBe("/settings/memory?domain=review&status=active");
      expect(closedSearch).toEqual({
        domain: "review",
        status: "active",
      });
      expect(resolveSettingsScope(closedSearch, [], environments)).toMatchObject({
        kind: "all",
        environmentIds: [ENV_LOCAL, ENV_REMOTE],
      });
    }
  });

  it.each([false, true])(
    "keeps the project environment filter through opening and closing a record (isServer=%s)",
    async (isServer) => {
      const closedHref = "/settings/memory?project=p&environmentId=remote";
      const router = createMemorySettingsRouter(closedHref, { isServer });
      await router.load();
      expect(router.state.location.href).toBe(closedHref);

      const key = { environmentId: EnvironmentId.make("remote"), id: "r" };
      await navigateToMemory(router, (prev) => buildMemoryLedgerRecordSearch(key, prev, prev));
      expect(router.state.location.href).toBe(
        `${closedHref}&recordEnvironmentId=remote&recordId=r`,
      );

      await navigateToMemory(router, (prev) => clearMemoryLedgerSelection(prev));
      expect(router.state.location.href).toBe(closedHref);
    },
  );

  it.each([false, true])(
    "keeps only list filters and explicit environment defaults after closing Create (isServer=%s)",
    async (isServer) => {
      const projectHref = "/settings/memory?project=p";
      const filteredHref = `${projectHref}&environmentId=remote`;
      for (const [initialHref, closedHref] of [
        [`${filteredHref}&recordEnvironmentId=local&recordId=r`, filteredHref],
        [projectHref, filteredHref],
        [`${filteredHref}&recordId=r`, projectHref],
      ] as const) {
        const router = createMemorySettingsRouter(initialHref, { isServer });
        await router.load();
        await navigateToMemory(router, (prev) =>
          buildMemoryLedgerCreateSearch(
            prev,
            initialHref === projectHref ? { environmentId: EnvironmentId.make("remote") } : prev,
          ),
        );
        expect(router.state.matches.at(-1)?.search).toMatchObject({ action: "create" });
        await navigateToMemory(router, (prev) => clearMemoryLedgerAction(prev));
        expect(router.state.location.href).toBe(closedHref);
      }
    },
  );

  describe.each([false, true])("Create from a selected record (isServer=%s)", (isServer) => {
    const project = "/settings/memory?project=p";
    const remote = `${project}&environmentId=remote`;
    const canonical = `${remote}&recordEnvironmentId=local&recordId=r`;

    it.each([null, "", "   "])(
      "keeps the list URL and suppresses Create for invalid environment default %j",
      async (environmentId) => {
        const router = createMemorySettingsRouter(canonical, { isServer });
        await router.load();
        await navigateToMemory(router, (prev) =>
          buildMemoryLedgerCreateSearch(prev, { environmentId } as SimMemoryLedgerSearch),
        );
        expect(router.state.location.href).toBe(remote);
      },
    );

    it.each([
      ...[canonical, remote].flatMap((initial) => [
        { initial, expected: remote },
        { initial, defaults: { domain: "ops" }, expected: `${remote}&domain=ops` },
        {
          initial,
          defaults: { environmentId: ENV_LOCAL },
          expected: `${project}&environmentId=${ENV_LOCAL}`,
        },
        {
          initial,
          defaults: { environmentId: undefined, domain: "ops" },
          expected: `${remote}&domain=ops`,
        },
        {
          initial,
          defaults: { environmentId: EnvironmentId.make("old"), recordId: "s", domain: "ops" },
          expected: `${remote}&domain=ops`,
        },
        {
          initial,
          defaults: { environmentId: ENV_LOCAL, recordEnvironmentId: ENV_REMOTE, recordId: "s" },
          expected: `${project}&environmentId=${ENV_LOCAL}`,
        },
      ]),
      { initial: `${remote}&recordId=r`, expected: project },
    ])(
      "closes to $expected starting at $initial with defaults $defaults",
      async ({ initial, defaults, expected }) => {
        const router = createMemorySettingsRouter(initial, { isServer });
        await router.load();
        await navigateToMemory(router, (prev) =>
          defaults === undefined
            ? buildMemoryLedgerCreateSearch(prev)
            : buildMemoryLedgerCreateSearch(prev, defaults),
        );
        expect(router.state.matches.at(-1)?.search).toMatchObject({ action: "create" });
        await navigateToMemory(router, (prev) => clearMemoryLedgerAction(prev));
        expect(router.state.location.href).toBe(expected);
      },
    );
  });

  it("preserves project scope and environmentId list filter when closing a canonical record link and across back/forward", async () => {
    const remoteEnvId = EnvironmentId.make("remote");
    const initialHref =
      "/settings/memory?project=p&environmentId=remote&recordEnvironmentId=remote&recordId=r";
    const closedHref = "/settings/memory?project=p&environmentId=remote";

    for (const isServer of [false, true]) {
      const router = createMemorySettingsRouter(initialHref, { isServer });
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe(initialHref);

      const initialSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(initialSearch).toEqual({
        project: "p",
        environmentId: remoteEnvId,
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      expect(memoryLedgerSearchToFilter(initialSearch)).toEqual({
        environmentId: remoteEnvId,
      });

      await navigateToMemory(router, (prev) => clearMemoryLedgerSelection(prev));
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe(closedHref);

      const closedSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(closedSearch).toEqual({
        project: "p",
        environmentId: remoteEnvId,
      });
      expect(memoryLedgerSearchToFilter(closedSearch)).toEqual({
        environmentId: remoteEnvId,
      });

      const reloadedClosed = createMemorySettingsRouter(router.state.location.href, { isServer });
      await reloadedClosed.load();
      expect(reloadedClosed.state.redirect).toBeUndefined();
      expect(reloadedClosed.state.location.href).toBe(closedHref);
      expect(reloadedClosed.state.matches.at(-1)?.search).toEqual({
        project: "p",
        environmentId: remoteEnvId,
      });

      router.history.back();
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe(initialHref);
      const backSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(backSearch).toEqual({
        project: "p",
        environmentId: remoteEnvId,
        recordEnvironmentId: remoteEnvId,
        recordId: "r",
      });
      expect(memoryLedgerSearchToFilter(backSearch)).toEqual({
        environmentId: remoteEnvId,
      });

      router.history.forward();
      await router.load();
      expect(router.state.redirect).toBeUndefined();
      expect(router.state.location.href).toBe(closedHref);
      const forwardSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(forwardSearch).toEqual({
        project: "p",
        environmentId: remoteEnvId,
      });
      expect(memoryLedgerSearchToFilter(forwardSearch)).toEqual({
        environmentId: remoteEnvId,
      });
    }
  });

  it("restores URL problemGroup precedence over local Uncategorized across back/forward navigation", async () => {
    const groupedHref = "/settings/memory?project=p&problemGroup=Race+conditions";
    const uncategorizedHref = "/settings/memory?project=p";

    for (const isServer of [false, true]) {
      const router = createMemorySettingsRouter(groupedHref, { isServer });
      await router.load();
      let localProblemGroup: string | null | undefined = undefined;

      // Selecting Uncategorized clears search.problemGroup and keeps local Uncategorized while search.problemGroup is undefined.
      localProblemGroup = null;
      await navigateToMemory(router, (prev) =>
        updateMemoryLedgerSearch(prev, { problemGroup: undefined }),
      );
      expect(router.state.location.href).toBe(uncategorizedHref);
      const clearedSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(
        memoryLedgerSearchToFilter(clearedSearch, { problemGroup: localProblemGroup }),
      ).toEqual({
        problemGroup: null,
      });

      // Back restores ?problemGroup=Race+conditions even if stale local.problemGroup === null has not reset yet.
      router.history.back();
      await router.load();
      expect(router.state.location.href).toBe(groupedHref);
      const backSearch = (router.state.matches.at(-1)?.search ?? {}) as SimMemoryLedgerSearch;
      expect(memoryLedgerSearchToFilter(backSearch, { problemGroup: localProblemGroup })).toEqual({
        problemGroup: "Race conditions",
      });
    }
  });
});

// Compile-time checks verifying exported dialog `onSubmit` prop signatures align with locked RPC inputs.
type AssertTrue<T extends true> = T;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type AssertNonNeverAssignable<From, To> = [From] extends [never]
  ? false
  : [From] extends [To]
    ? true
    : false;

type EditorOnSubmitArg = Parameters<SimMemoryEditorDialogProps["onSubmit"]>[0];
type ObservationOnSubmitArg = Parameters<SimMemoryObservationDialogProps["onSubmit"]>[0];
type ConfirmOnSubmitArg = Parameters<SimMemoryConfirmActionDialogProps["onSubmit"]>[0];

type EditorCreateSubmissionArg = Extract<EditorOnSubmitArg, { readonly kind: "create" }>;
type EditorReviseSubmissionArg = Extract<EditorOnSubmitArg, { readonly kind: "revise" }>;
type ConfirmSetScopeSubmissionArg = Extract<ConfirmOnSubmitArg, { readonly kind: "setScope" }>;
type ConfirmSetStatusSubmissionArg = Extract<ConfirmOnSubmitArg, { readonly kind: "setStatus" }>;

type DialogSubmitRpcContractChecks = [
  AssertTrue<AssertExact<EditorOnSubmitArg["kind"], "create" | "revise">>,
  AssertTrue<AssertExact<ObservationOnSubmitArg["kind"], "recordObservation">>,
  AssertTrue<AssertExact<ConfirmOnSubmitArg["kind"], "setScope" | "setStatus">>,
  AssertTrue<AssertNonNeverAssignable<EditorOnSubmitArg["environmentId"], EnvironmentId>>,
  AssertTrue<AssertNonNeverAssignable<ObservationOnSubmitArg["environmentId"], EnvironmentId>>,
  AssertTrue<AssertNonNeverAssignable<ConfirmOnSubmitArg["environmentId"], EnvironmentId>>,
  AssertTrue<
    AssertNonNeverAssignable<
      EditorCreateSubmissionArg["dto"] & { readonly requestId: string },
      SimMemoryCreateInput
    >
  >,
  AssertTrue<
    AssertNonNeverAssignable<
      EditorReviseSubmissionArg["dto"] & { readonly requestId: string },
      SimMemoryReviseInput
    >
  >,
  AssertTrue<
    AssertNonNeverAssignable<
      ObservationOnSubmitArg["dto"] & { readonly requestId: string },
      SimMemoryRecordObservationInput
    >
  >,
  AssertTrue<
    AssertNonNeverAssignable<
      ConfirmSetScopeSubmissionArg["dto"] & { readonly requestId: string },
      SimMemorySetScopeInput
    >
  >,
  AssertTrue<
    AssertNonNeverAssignable<
      ConfirmSetStatusSubmissionArg["dto"] & { readonly requestId: string },
      SimMemorySetStatusInput
    >
  >,
];

export type _SimMemoryDialogSubmitRpcContractChecks = DialogSubmitRpcContractChecks;
