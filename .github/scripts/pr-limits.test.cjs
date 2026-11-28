const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { decide, enforceOpenLimit, parseExemptions, sweep } = require("./pr-limits.cjs");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE_NOW = Date.parse("2026-09-05T00:00:00Z");

const EXEMPTIONS_TEXT = "# test exemptions\ngithub:maintainer\n";
const VOUCHED_TEXT = "# test vouched\ngithub:trusted-dev\n-github:banned-dev spam\n";

const flushMicrotasks = () =>
  Promise.resolve()
    .then(() => {})
    .then(() => {})
    .then(() => {});

function createReadFileStub({ exemptions = EXEMPTIONS_TEXT, vouched = VOUCHED_TEXT } = {}) {
  return (filePath) => {
    if (filePath.endsWith("TRIAGE_EXEMPTIONS.td")) return exemptions;
    if (filePath.endsWith("VOUCHED.td")) return vouched;
    throw new Error(`Unexpected file read: ${filePath}`);
  };
}

function createCoreStub() {
  const logs = { info: [], notice: [], warning: [] };
  return {
    logs,
    core: {
      info(message) {
        logs.info.push(message);
      },
      notice(message) {
        logs.notice.push(message);
      },
      warning(message) {
        logs.warning.push(message);
      },
    },
  };
}

function createContext(payload = {}) {
  return {
    payload,
    repo: { owner: "example", repo: "app" },
  };
}

function makePr(number, overrides = {}) {
  return {
    number,
    mergeable: "CONFLICTING",
    baseRefName: "main",
    updatedAt: new Date(BASE_NOW - HOUR_MS).toISOString(),
    author: { login: "contributor" },
    labels: { nodes: [{ name: "vouch:unvouched" }] },
    timelineItems: { nodes: [] },
    ...overrides,
  };
}

function makeClosableConflictPr(number, overrides = {}) {
  return makePr(number, {
    mergeable: "CONFLICTING",
    updatedAt: new Date(BASE_NOW - 8 * DAY_MS).toISOString(),
    labels: { nodes: [{ name: "vouch:unvouched" }, { name: "needs-rebase" }] },
    ...overrides,
  });
}

function makeGithubStub({
  graphql,
  createComment,
  addLabels,
  removeLabel,
  updatePull,
  getCollaboratorPermissionLevel,
} = {}) {
  const calls = {
    graphql: [],
    createComment: [],
    addLabels: [],
    removeLabel: [],
    updatePull: [],
    getCollaboratorPermissionLevel: [],
  };
  return {
    calls,
    github: {
      async graphql(query, variables) {
        calls.graphql.push({ query, variables });
        if (graphql) return graphql(query, variables, calls.graphql.length);
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        };
      },
      rest: {
        issues: {
          async createComment(params) {
            calls.createComment.push(params);
            if (createComment) return createComment(params);
          },
          async addLabels(params) {
            calls.addLabels.push(params);
            if (addLabels) return addLabels(params);
          },
          async removeLabel(params) {
            calls.removeLabel.push(params);
            if (removeLabel) return removeLabel(params);
          },
        },
        pulls: {
          async update(params) {
            calls.updatePull.push(params);
            if (updatePull) return updatePull(params);
          },
        },
        repos: {
          async getCollaboratorPermissionLevel(params) {
            calls.getCollaboratorPermissionLevel.push(params);
            if (getCollaboratorPermissionLevel) return getCollaboratorPermissionLevel(params);
            return { data: { permission: "none" } };
          },
        },
      },
    },
  };
}

function statusError(status, message = `HTTP ${status}`) {
  return Object.assign(new Error(message), { status });
}

test("sweep recovers from transient 5xx GraphQL errors on attempt 4 with 1s, 2s, 3s delays", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: BASE_NOW });
  const setTimeoutMock = t.mock.method(globalThis, "setTimeout");
  t.mock.method(fs, "readFileSync", createReadFileStub());

  const transientStatuses = [500, 502, 503];
  const { github, calls } = makeGithubStub({
    graphql(_query, _variables, attempt) {
      if (attempt <= transientStatuses.length) {
        throw statusError(transientStatuses[attempt - 1]);
      }
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      };
    },
  });
  const { core } = createCoreStub();

  const run = sweep({ github, context: createContext(), core, dryRun: true });
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 1);

  t.mock.timers.tick(999);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 1);
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 2);

  t.mock.timers.tick(1999);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 2);
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 3);

  t.mock.timers.tick(2999);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 3);
  t.mock.timers.tick(1);

  const count = await run;
  assert.deepEqual(count, {});
  assert.equal(calls.graphql.length, 4);
  assert.deepEqual(
    setTimeoutMock.mock.calls.map((call) => call.arguments[1]),
    [1_000, 2_000, 3_000],
  );
});

test("enforceOpenLimit recovers from transient 5xx GraphQL errors on attempt 4 with 1s, 2s, 3s delays", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: BASE_NOW });
  const setTimeoutMock = t.mock.method(globalThis, "setTimeout");
  t.mock.method(fs, "readFileSync", createReadFileStub());

  const { github, calls } = makeGithubStub({
    graphql(_query, _variables, attempt) {
      if (attempt < 4) throw statusError(502);
      return {
        search: {
          nodes: [{ number: 1 }, { number: 2 }],
        },
      };
    },
  });
  const { core } = createCoreStub();
  const context = createContext({
    action: "opened",
    sender: { login: "contributor" },
    pull_request: {
      number: 10,
      user: { login: "contributor", type: "User" },
      labels: [],
    },
  });

  const run = enforceOpenLimit({ github, context, core, dryRun: false });
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 1);

  const expectedDelays = [1_000, 2_000, 3_000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    t.mock.timers.tick(expectedDelays[i]);
    await flushMicrotasks();
    assert.equal(calls.graphql.length, i + 2);
  }

  await run;
  assert.equal(calls.graphql.length, 4);
  assert.equal(calls.createComment.length, 0);
  assert.equal(calls.updatePull.length, 0);
  assert.deepEqual(
    setTimeoutMock.mock.calls.map((call) => call.arguments[1]),
    [1_000, 2_000, 3_000],
  );
});

test("sweep propagates persistent 5xx GraphQL errors after 4 attempts and 1s, 2s, 3s delays", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: BASE_NOW });
  const setTimeoutMock = t.mock.method(globalThis, "setTimeout");
  t.mock.method(fs, "readFileSync", createReadFileStub());

  const { github, calls } = makeGithubStub({
    graphql() {
      throw statusError(502, "Bad Gateway");
    },
  });
  const { core } = createCoreStub();

  const run = sweep({ github, context: createContext(), core, dryRun: true });
  const expectation = assert.rejects(run, { status: 502, message: "Bad Gateway" });

  await flushMicrotasks();
  assert.equal(calls.graphql.length, 1);

  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 2);

  t.mock.timers.tick(2_000);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 3);

  t.mock.timers.tick(3_000);
  await flushMicrotasks();
  assert.equal(calls.graphql.length, 4);
  await expectation;

  assert.equal(calls.graphql.length, 4);
  assert.deepEqual(
    setTimeoutMock.mock.calls.map((call) => call.arguments[1]),
    [1_000, 2_000, 3_000],
  );
});

test("non-5xx GraphQL errors propagate immediately after 1 attempt with no retry delays", async (t) => {
  const cases = [
    { label: "status 403", error: statusError(403, "Forbidden") },
    { label: "status 404", error: statusError(404, "Not Found") },
    { label: "status 600", error: statusError(600, "Out of Range") },
    { label: "non-integer status 502.5", error: statusError(502.5, "Non-Integer") },
    { label: "no numeric status", error: new Error("ECONNRESET") },
    { label: "non-numeric status", error: Object.assign(new Error("weird"), { status: "502" }) },
  ];

  for (const { label, error } of cases) {
    await t.test(label, async () => {
      const delays = [];
      const { github, calls } = makeGithubStub({
        graphql() {
          throw error;
        },
      });
      const { core } = createCoreStub();

      await assert.rejects(
        sweep({
          github,
          context: createContext(),
          core,
          dryRun: true,
          pause: async (ms) => {
            delays.push(ms);
          },
          now: BASE_NOW,
          readFile: createReadFileStub(),
        }),
        (caught) => caught === error,
      );
      assert.equal(calls.graphql.length, 1);
      assert.deepEqual(delays, []);
    });
  }
});

test("REST writes are never retried on transient 5xx errors", async (t) => {
  await t.test("createComment in sweep", async () => {
    const delays = [];
    const { github, calls } = makeGithubStub({
      graphql() {
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makePr(1)],
            },
          },
        };
      },
      createComment() {
        throw statusError(502, "comment failed");
      },
    });
    const { core } = createCoreStub();

    await assert.rejects(
      sweep({
        github,
        context: createContext(),
        core,
        dryRun: false,
        pause: async (ms) => {
          delays.push(ms);
        },
        now: BASE_NOW,
        readFile: createReadFileStub(),
      }),
      { status: 502, message: "comment failed" },
    );
    assert.equal(calls.createComment.length, 1);
    assert.equal(calls.addLabels.length, 0);
    assert.deepEqual(delays, []);
  });

  await t.test("addLabels in sweep", async () => {
    const delays = [];
    const { github, calls } = makeGithubStub({
      graphql() {
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [makePr(2)],
            },
          },
        };
      },
      addLabels() {
        throw statusError(502, "label failed");
      },
    });
    const { core } = createCoreStub();

    await assert.rejects(
      sweep({
        github,
        context: createContext(),
        core,
        dryRun: false,
        pause: async (ms) => {
          delays.push(ms);
        },
        now: BASE_NOW,
        readFile: createReadFileStub(),
      }),
      { status: 502, message: "label failed" },
    );
    assert.equal(calls.createComment.length, 1);
    assert.equal(calls.addLabels.length, 1);
    assert.deepEqual(delays, []);
  });

  await t.test("removeLabel in sweep", async () => {
    const delays = [];
    const { github, calls } = makeGithubStub({
      graphql() {
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                makePr(3, {
                  mergeable: "MERGEABLE",
                  labels: { nodes: [{ name: "vouch:unvouched" }, { name: "needs-rebase" }] },
                }),
              ],
            },
          },
        };
      },
      removeLabel() {
        throw statusError(502, "removeLabel failed");
      },
    });
    const { core } = createCoreStub();

    await assert.rejects(
      sweep({
        github,
        context: createContext(),
        core,
        dryRun: false,
        pause: async (ms) => {
          delays.push(ms);
        },
        now: BASE_NOW,
        readFile: createReadFileStub(),
      }),
      { status: 502, message: "removeLabel failed" },
    );
    assert.equal(calls.removeLabel.length, 1);
    assert.deepEqual(delays, []);
  });

  await t.test("pulls.update in enforceOpenLimit", async () => {
    const delays = [];
    const { github, calls } = makeGithubStub({
      graphql() {
        return {
          search: {
            nodes: [{ number: 1 }, { number: 2 }, { number: 3 }],
          },
        };
      },
      updatePull() {
        throw statusError(502, "close failed");
      },
    });
    const { core } = createCoreStub();
    const context = createContext({
      action: "opened",
      sender: { login: "contributor" },
      pull_request: {
        number: 10,
        user: { login: "contributor", type: "User" },
        labels: [],
      },
    });

    await assert.rejects(
      enforceOpenLimit({
        github,
        context,
        core,
        dryRun: false,
        pause: async (ms) => {
          delays.push(ms);
        },
        readFile: createReadFileStub(),
      }),
      { status: 502, message: "close failed" },
    );
    assert.equal(calls.createComment.length, 1);
    assert.equal(calls.updatePull.length, 1);
    assert.deepEqual(delays, []);
  });
});

test("sweep honors MAX_REQUESTS_PER_RUN = 200", async () => {
  const prs = Array.from({ length: 205 }, (_, i) => makePr(i + 1));
  const delays = [];
  const { github, calls } = makeGithubStub({
    graphql() {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: prs,
          },
        },
      };
    },
  });
  const { core } = createCoreStub();

  const count = await sweep({
    github,
    context: createContext(),
    core,
    dryRun: false,
    pause: async (ms) => {
      delays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });

  assert.deepEqual(count, { "request-rebase": 200 });
  assert.equal(calls.createComment.length, 200);
  assert.equal(calls.addLabels.length, 200);
  assert.equal(delays.length, 200);
  assert.ok(delays.every((ms) => ms === 2_000));
});

test("sweep honors MAX_CLOSES_PER_RUN = 100 and stops rechecking after 100 closes", async () => {
  const prs = Array.from({ length: 105 }, (_, i) => makeClosableConflictPr(i + 1));
  const delays = [];
  let recheckCalls = 0;
  const { github, calls } = makeGithubStub({
    graphql(query) {
      if (query.includes("pullRequests(")) {
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: prs,
            },
          },
        };
      }
      recheckCalls += 1;
      return {
        repository: {
          pullRequest: {
            state: "OPEN",
            mergeable: "CONFLICTING",
            updatedAt: new Date(BASE_NOW - 8 * DAY_MS).toISOString(),
            labels: { nodes: [{ name: "vouch:unvouched" }, { name: "needs-rebase" }] },
          },
        },
      };
    },
  });
  const { core } = createCoreStub();

  const count = await sweep({
    github,
    context: createContext(),
    core,
    dryRun: false,
    pause: async (ms) => {
      delays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });

  assert.deepEqual(count, { "close-conflict": 100 });
  assert.equal(recheckCalls, 100);
  assert.equal(calls.updatePull.length, 100);
  assert.equal(delays.length, 100);
});

test("sweep honors MAX_RECHECKS_PER_RUN = 300 when rechecks decline to close", async () => {
  const prs = Array.from({ length: 305 }, (_, i) => makeClosableConflictPr(i + 1));
  const delays = [];
  let recheckCalls = 0;
  const { github, calls } = makeGithubStub({
    graphql(query) {
      if (query.includes("pullRequests(")) {
        return {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: prs,
            },
          },
        };
      }
      recheckCalls += 1;
      return {
        repository: {
          pullRequest: {
            state: recheckCalls % 2 === 0 ? "CLOSED" : "OPEN",
            mergeable: "MERGEABLE",
            updatedAt: new Date(BASE_NOW - 8 * DAY_MS).toISOString(),
            labels: { nodes: [{ name: "vouch:unvouched" }, { name: "needs-rebase" }] },
          },
        },
      };
    },
  });
  const { core } = createCoreStub();

  const count = await sweep({
    github,
    context: createContext(),
    core,
    dryRun: false,
    pause: async (ms) => {
      delays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });

  assert.deepEqual(count, {});
  assert.equal(recheckCalls, 300);
  assert.equal(calls.updatePull.length, 0);
  assert.deepEqual(delays, []);
});

test("sweep pauses WRITE_PAUSE_MS = 2000 after each write only when dryRun is false", async () => {
  const prs = [makePr(1), makePr(2)];

  const liveDelays = [];
  const liveStub = makeGithubStub({
    graphql() {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: prs,
          },
        },
      };
    },
  });
  await sweep({
    github: liveStub.github,
    context: createContext(),
    core: createCoreStub().core,
    dryRun: false,
    pause: async (ms) => {
      liveDelays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });
  assert.deepEqual(liveDelays, [2_000, 2_000]);
  assert.equal(liveStub.calls.createComment.length, 2);

  const dryDelays = [];
  const dryStub = makeGithubStub({
    graphql() {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: prs,
          },
        },
      };
    },
  });
  const dryCount = await sweep({
    github: dryStub.github,
    context: createContext(),
    core: createCoreStub().core,
    dryRun: true,
    pause: async (ms) => {
      dryDelays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });
  assert.deepEqual(dryCount, { "request-rebase": 2 });
  assert.deepEqual(dryDelays, []);
  assert.equal(dryStub.calls.createComment.length, 0);
});

test("sweep pauses MERGEABLE_WAIT_MS = 300000 and re-lists when any PR has UNKNOWN mergeability", async () => {
  const delays = [];
  let listCalls = 0;
  const { github, calls } = makeGithubStub({
    graphql() {
      listCalls += 1;
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [makePr(1, { mergeable: listCalls === 1 ? "UNKNOWN" : "CONFLICTING" })],
          },
        },
      };
    },
  });
  const { core } = createCoreStub();

  const count = await sweep({
    github,
    context: createContext(),
    core,
    dryRun: true,
    pause: async (ms) => {
      delays.push(ms);
    },
    now: BASE_NOW,
    readFile: createReadFileStub(),
  });

  assert.equal(listCalls, 2);
  assert.equal(calls.graphql.length, 2);
  assert.deepEqual(delays, [300_000]);
  assert.deepEqual(count, { "request-rebase": 1 });
});

test("decide enforces SAME_MOMENT_MS = 30000 boundary for post-notice activity", () => {
  const exemptions = parseExemptions(EXEMPTIONS_TEXT);
  const noticeAt = BASE_NOW - 73 * HOUR_MS;
  const makeNoticedPr = (deltaMs) =>
    makePr(42, {
      updatedAt: new Date(noticeAt + deltaMs).toISOString(),
      labels: { nodes: [{ name: "triage:closing" }] },
      timelineItems: {
        nodes: [{ createdAt: new Date(noticeAt).toISOString(), label: { name: "triage:closing" } }],
      },
    });

  assert.equal(decide(makeNoticedPr(30_000), exemptions, BASE_NOW), "close-notice");
  assert.equal(decide(makeNoticedPr(30_000), exemptions, noticeAt + 71 * HOUR_MS), "skip");
  assert.equal(decide(makeNoticedPr(30_001), exemptions, BASE_NOW), "clear-notice");
});

test("parseExemptions normalizes logins and fails closed on invalid input", () => {
  const parsed = parseExemptions("# comment\n\ngithub:Alice\ngithub:bob-1\n");
  assert.deepEqual([...parsed], ["alice", "bob-1"]);
  assert.throws(() => parseExemptions("# only comment\n"), /no entries/);
  assert.throws(() => parseExemptions("not-a-login\n"), /malformed entry/);
  assert.throws(() => parseExemptions("github:Alice\ngithub:alice\n"), /duplicate entry/);
});
