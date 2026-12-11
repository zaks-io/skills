import { migrateFixtureState, currentFixture } from "./helpers/planner-fixtures.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { validateInput } from "../skills/ziw-orchestrate/scripts/planner-input-validator.mjs";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "skills", "ziw-orchestrate", "scripts", "tick-snapshot.mjs");

test("tick-snapshot paginates and retains current and renamed paths for planner collision checks", (t) => {
  const bin = mkdtempSync(path.join(tmpdir(), "ziw-gh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const gh = path.join(bin, "gh");
  const baselineHead = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  writeFileSync(
    gh,
    `#!/usr/bin/env node
const endpoint = process.argv.find((arg) => arg.includes("/pulls/") && arg.includes("/files"));
if (endpoint) {
  const number = Number(endpoint.match(/pulls\\/(\\d+)/)[1]);
  process.stdout.write(JSON.stringify([[{
    filename: "src/shared.js",
    previous_filename: "src/previous.js",
    status: "renamed",
    sha: number === 1 ? "same-reviewed-blob" : "changed-blob",
    additions: 2,
    deletions: 1,
    changes: 3
  }]]));
  process.exit(0);
}
const after = process.argv.find((arg) => arg.startsWith("after="));
const second = Boolean(after);
const number = second ? 2 : 1;
const repository = {
  defaultBranchRef: { name: "main", target: { oid: ${JSON.stringify(baselineHead)}, statusCheckRollup: null } },
  pullRequests: {
    totalCount: 2,
    pageInfo: { hasNextPage: !second, endCursor: second ? null : "cursor-1" },
    nodes: [{
      number,
      title: "PR " + number,
      body: "Fix https://linear.app/example/issue/SKI-12/title and https://linear.app/example/issue/SKI-12. Ignore SKI-13 and https://linear.app.evil/example/issue/SKI-14",
      url: "https://example.com/pr/" + number,
      isDraft: false,
      updatedAt: "2026-07-20T00:00:00Z",
      changedFiles: 1,
      author: { login: "worker", __typename: "User" },
      headRefName: "work-" + number,
      headRefOid: "head-" + number,
      baseRefName: "main",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      labels: { nodes: [] },
      reviewThreads: { totalCount: 0, nodes: [] },
      reviews: { nodes: [] },
      commits: { nodes: [] }
    }]
  }
};
process.stdout.write(JSON.stringify({ data: { repository } }));
`,
  );
  chmodSync(gh, 0o755);

  const output = JSON.parse(
    execFileSync("node", [script, "--repo", "zaks-io/skills", "--limit", "1"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    }),
  );

  assert.equal(validateInput(output), true, JSON.stringify(validateInput.errors));
  assert.equal(output.v, 3);
  assert.deepEqual(output.prs[0].linkedIssues, [{ issueKey: "SKI-12" }]);
  assert.equal("body" in output.prs[0], false);
  assert.equal(output.footprint.openPrCount, 2);
  assert.deepEqual(
    output.prs.map((pr) => pr.number),
    [1, 2],
  );
  assert.match(output.prs[0].reviewDiffFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(output.prs[0].reviewDiffFingerprint, output.prs[1].reviewDiffFingerprint);
  assert.equal(output.prs[0].changedFiles, 1);
  assert.deepEqual(output.prs[0].footprint, ["src/shared.js", "src/previous.js"]);

  const input = path.join(bin, "planner-input.json");
  writeFileSync(
    input,
    JSON.stringify({
      snapshot: output,
      config: { workerConcurrencyCap: 3 },
      state: {
        v: 3,
        repo: "zaks-io/skills",
        startableTickets: [
          { issueKey: "SKI-100", labels: ["risk-normal"], footprint: ["src/shared.js"] },
          { issueKey: "SKI-101", labels: ["risk-normal"], footprint: ["src/previous.js"] },
          { issueKey: "SKI-102", labels: ["risk-normal"], footprint: ["src/separate.js"] },
        ],
      },
    }),
  );
  const planned = JSON.parse(
    execFileSync(
      "node",
      [path.join(root, "skills/ziw-orchestrate/scripts/tick-plan.mjs"), input, "--debug"],
      { cwd: root, encoding: "utf8" },
    ),
  );
  assert.deepEqual(
    planned.decisions.dispatch.selected.map((ticket) => ticket.id),
    ["SKI-102"],
  );
  assert.deepEqual(
    planned.decisions.dispatch.deferred.map((ticket) => ticket.id),
    ["SKI-100", "SKI-101"],
  );
});

const lookupUuid = "11111111-2222-4333-8444-555555555555";
const outsideUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const tickPlan = path.join(root, "skills", "ziw-orchestrate", "scripts", "tick-plan.mjs");

function offlineCollector(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-collector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ghLog = path.join(dir, "gh.log");
  const linearLog = path.join(dir, "linear.log");
  const preload = path.join(dir, "offline-linear.mjs");
  const gh = path.join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(ghLog)}, "called\\n");
if (process.argv.includes("repos/zaks-io/skills/pulls/22")) {
  process.stdout.write(JSON.stringify({ number:22, state:"closed", merged:false,
    html_url:"https://github.com/zaks-io/skills/pull/22", title:"Historical PR", body:"",
    head:{sha:"legacy-head",ref:"legacy-pr"}, base:{ref:"main"} }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ data: { repository: {
  defaultBranchRef: { name: "main", target: { oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } } } },
  pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }
} } }));
`,
  );
  chmodSync(gh, 0o755);
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
const issue = (identifier, id, route = "zaks-io/skills") => ({
  identifier, ...(id ? { id } : {}), title: identifier, priority: 1, estimate: 1,
  team: { id: "offline-team" },
  updatedAt: "2026-12-11T10:00:00.000Z",
  url: "https://linear.app/offline/issue/" + identifier,
  state: { name: "Todo", type: "unstarted" },
  labels: { nodes: ["kind-slice", "risk-normal", "ready-for-agent", route].map(name => ({ name })) },
  description: "## Outcome\\nFix issue\\n## In scope\\nFix\\n## Out of scope\\nOther changes\\n## Acceptance criteria\\nWorks\\n## Checks\\npnpm test\\n## Dependencies\\nNone\\n## File footprint\\n\\n- src/candidate/" + identifier + ".ts",
  inverseRelations: { pageInfo: { hasNextPage: false }, nodes: [] }
});
const filterMatches = (filter, record) => {
  if (!filter || !record) return false;
  if (Array.isArray(filter.or)) return filter.or.some((clause) => filterMatches(clause, record));
  if (Array.isArray(filter.and)) return filter.and.every((clause) => filterMatches(clause, record));
  if (filter.id?.in) return Boolean(record.id && filter.id.in.includes(String(record.id).toLowerCase()));
  if (filter.team?.key?.eq) return String(record.identifier ?? "").split("-")[0].toUpperCase() === filter.team.key.eq.toUpperCase();
  if (filter.number?.in) return filter.number.in.includes(Number(String(record.identifier ?? "").split("-")[1]));
  return false;
};
const extractIds = (filter) => {
  if (!filter) return [];
  if (Array.isArray(filter.or)) return filter.or.flatMap(extractIds);
  if (filter.id?.in) return filter.id.in;
  if (Array.isArray(filter.and)) {
    const team = filter.and.find((clause) => clause.team?.key?.eq)?.team?.key?.eq;
    const nums = filter.and.find((clause) => clause.number?.in)?.number?.in ?? [];
    return team ? nums.map((num) => team + "-" + num) : [];
  }
  return [];
};
globalThis.fetch = async (url, options) => {
  if (url !== "https://api.linear.app/graphql") throw new Error("unexpected offline transport target");
  const { query, variables } = JSON.parse(options.body);
  let data;
  if (query.includes("teams(first")) {
    appendFileSync(${JSON.stringify(linearLog)}, JSON.stringify({ type: "teams" }) + "\\n");
    data = { teams: { nodes: [{ id: "offline-team", key: "SKI", name: "Offline" }] } };
  } else if (variables?.updatedAfter) {
    appendFileSync(${JSON.stringify(linearLog)}, JSON.stringify({ type: "delta", updatedAfter: variables.updatedAfter }) + "\\n");
    data = { issues: { pageInfo: { hasNextPage: false }, nodes: [] } };
  } else if (variables?.filter) {
    const ids = extractIds(variables.filter);
    for (const id of ids) {
      appendFileSync(${JSON.stringify(linearLog)}, JSON.stringify({ type: "lookup", id }) + "\\n");
    }
    appendFileSync(${JSON.stringify(linearLog)}, JSON.stringify({ type: "batchLookup", ids }) + "\\n");
    const issueById = {
      ${JSON.stringify(lookupUuid)}: issue("SKI-12", ${JSON.stringify(lookupUuid)}),
      ${JSON.stringify(outsideUuid)}: issue("SKI-999", ${JSON.stringify(outsideUuid)}, "zaks-io/another-repo"),
      "SKI-11": { ...issue("SKI-11", "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa"), state: { name: "Done", type: "completed" } }
    };
    data = { issues: { pageInfo: { hasNextPage: false }, nodes: Object.values(issueById).filter((record) => filterMatches(variables.filter, record)) } };
  } else {
    appendFileSync(${JSON.stringify(linearLog)}, JSON.stringify({ type: "issues" }) + "\\n");
    data = { issues: { pageInfo: { hasNextPage: false }, nodes: [issue("SKI-12"), issue("SKI-13")] } };
  }
  return { ok: true, json: async () => ({ data }) };
};
`,
  );
  return {
    dir,
    ghLog,
    linearLog,
    preload,
    env: {
      ...process.env,
      TMPDIR: dir,
      LINEAR_API_KEY: "offline-fixture-credential",
      LINEAR_API_URL: "https://api.linear.app/graphql",
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    },
  };
}

const collectorCases = [
  {
    name: "v2 dedicated worker issueId",
    state: {
      dispatches: [
        {
          issueId: lookupUuid,
          sessionId: "live-worker",
          state: "running",
          footprint: ["src/worker.ts"],
        },
      ],
    },
  },
  {
    name: "v3 worker UUID",
    state: {
      dispatches: [
        {
          issueUuid: lookupUuid,
          sessionId: "live-worker",
          state: "running",
          footprint: ["src/worker.ts"],
        },
      ],
    },
  },
  {
    name: "v3 scope UUID",
    state: {
      dispatches: [
        {
          issueKey: "SKI-12",
          sessionId: "live-worker",
          state: "running",
          footprint: ["src/worker.ts"],
        },
      ],
      scopeIssues: [{ issueUuid: lookupUuid }, { issueUuid: outsideUuid }],
    },
  },
];

for (const { name, state } of collectorCases) {
  test(`tick-snapshot --state automatically hydrates ${name} before planner duplicate protection`, (t) => {
    const fixture = offlineCollector(t);
    const stateFile = path.join(fixture.dir, "state.json");
    writeFileSync(stateFile, JSON.stringify(migrateFixtureState(state, "zaks-io/skills")));
    const snapshot = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          fixture.preload,
          script,
          "--repo",
          "zaks-io/skills",
          "--linear-team",
          "SKI",
          "--linear-state",
          "Todo",
          "--no-local-worktrees",
          "--state",
          stateFile,
        ],
        { cwd: root, encoding: "utf8", env: fixture.env },
      ),
    );
    assert.equal(validateInput(snapshot), true, JSON.stringify(validateInput.errors));
    const calls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(
      calls.filter((call) => call.type === "lookup" && call.id === lookupUuid).length,
      1,
    );
    assert.deepEqual(snapshot.linear.candidateIssues, [
      { issueKey: "SKI-12" },
      { issueKey: "SKI-13" },
    ]);
    assert.deepEqual(
      snapshot.linear.issues.map((issue) => issue.issueKey),
      ["SKI-12", "SKI-13"],
    );
    assert.ok(
      snapshot.linear.issueMetadata.some(
        (issue) => issue.issueUuid === lookupUuid && issue.issueKey === "SKI-12",
      ),
    );
    if (state.scopeIssues) {
      assert.equal(
        calls.filter((call) => call.type === "lookup" && call.id === outsideUuid).length,
        1,
      );
      assert.ok(snapshot.linear.issueMetadata.some((issue) => issue.issueKey === "SKI-999"));
    }
    const planInput = path.join(fixture.dir, "plan.json");
    writeFileSync(planInput, JSON.stringify(snapshot));
    const planned = JSON.parse(
      execFileSync(process.execPath, [tickPlan, planInput, "--state", stateFile, "--debug"], {
        cwd: root,
        encoding: "utf8",
        env: fixture.env,
      }),
    );
    assert.ok(
      !planned.actions.some(
        (action) => action.kind === "dispatch" && action.target === "ticket:SKI-12",
      ),
    );
    assert.ok(
      planned.holds.some(
        (hold) => hold.reason === "DELIVERY_ALREADY_ACTIVE" && hold.target === "ticket:SKI-12",
      ),
    );
    assert.equal(
      planned.actions.some(
        (action) => action.kind === "dispatch" && action.target === "ticket:SKI-13",
      ),
      !state.scopeIssues,
    );
    assert.ok(
      !planned.actions.some(
        (action) => action.kind === "dispatch" && action.target === "ticket:SKI-999",
      ),
    );
    const compact = JSON.parse(
      execFileSync(process.execPath, [tickPlan, planInput, "--state", stateFile], {
        cwd: root,
        encoding: "utf8",
        env: fixture.env,
      }),
    );
    for (const field of ["actions", "holds", "waits", "warnings", "capacity"])
      assert.deepEqual(compact[field], planned[field]);
    assert.equal(planned.capacity.used, 1);
    assert.deepEqual(planned.warnings, []);
  });
}

for (const rawState of [
  "not valid JSON",
  JSON.stringify({ dispatches: "invalid-array" }),
  JSON.stringify({ dispatches: [{ sessionId: "live", issueUuId: lookupUuid }] }),
]) {
  test(`tick-snapshot rejects invalid --state before gh ${rawState.slice(0, 20)}`, (t) => {
    const fixture = offlineCollector(t);
    const stateFile = path.join(fixture.dir, "invalid-state.json");
    writeFileSync(stateFile, rawState);
    const result = spawnSync(
      process.execPath,
      ["--import", fixture.preload, script, "--repo", "zaks-io/skills", "--state", stateFile],
      { cwd: root, encoding: "utf8", env: fixture.env },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--state(?::|\/)/);
    assert.equal(existsSync(fixture.ghLog), false);
    assert.equal(existsSync(fixture.linearLog), false);
  });
}

test("tick-plan rejects misspelled external state identities before emitting actions", (t) => {
  const fixture = offlineCollector(t);
  const snapshotFile = path.join(fixture.dir, "snapshot.json");
  const stateFile = path.join(fixture.dir, "state.json");
  writeFileSync(
    snapshotFile,
    JSON.stringify({
      v: 3,
      repo: "zaks-io/skills",
      prs: [],
      worktrees: [],
      linear: { issues: [] },
    }),
  );
  writeFileSync(
    stateFile,
    JSON.stringify({ dispatches: [{ sessionId: "live", issueUuId: lookupUuid }] }),
  );
  const result = spawnSync(process.execPath, [tickPlan, snapshotFile, "--state", stateFile], {
    cwd: root,
    encoding: "utf8",
    env: fixture.env,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /state|schema/);
  assert.equal(result.stdout, "");
  assert.equal(existsSync(fixture.ghLog), false);
  assert.equal(existsSync(fixture.linearLog), false);
});

test("tick-snapshot rejects --state without a file before gh", (t) => {
  const fixture = offlineCollector(t);
  const result = spawnSync(
    process.execPath,
    ["--import", fixture.preload, script, "--repo", "zaks-io/skills", "--state"],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--state/);
  assert.equal(existsSync(fixture.ghLog), false);
  assert.equal(existsSync(fixture.linearLog), false);
});

test("more than fifty settled merges do not consume referenced-issue lookups", (t) => {
  const fixture = offlineCollector(t);
  const state = {
    v: 3,
    repo: "zaks-io/skills",
    scopeIssues: [{ issueKey: "SKI-12" }],
    mergeResultsByPr: {},
    dispatches: [],
    pullRequests: [],
    reviewEvidenceChecks: [],
  };
  for (let number = 100; number < 151; number++) {
    const issueKey = `SKI-${number}`;
    state.mergeResultsByPr[number] = {
      issueKey,
      headSha: "h1",
      mergeCommitSha: "m1",
      postMergeCheck: "passed",
      trackerUpdatedAt: "2026-11-01T12:00:00Z",
    };
    state.dispatches.push({
      issueKey,
      prNumber: number,
      sessionId: `worker-${number}`,
      status: "returned",
    });
    state.pullRequests.push({ issueKey, number, state: "merged" });
    state.reviewEvidenceChecks.push({ issueKey, prNumber: number });
  }
  const { snapshot } = collectState(fixture, state);
  assert.deepEqual(snapshot.prs, []);
  const calls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    calls.filter((call) => call.type === "lookup"),
    [],
  );
});

function collectState(fixture, state, stateSyntax = "separate") {
  const file = path.join(fixture.dir, "state.json");
  writeFileSync(file, JSON.stringify(migrateFixtureState(state, "zaks-io/skills")));
  const stateArgs = stateSyntax === "equals" ? [`--state=${file}`] : ["--state", file];
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      fixture.preload,
      script,
      "--repo=zaks-io/skills",
      "--linear-team=SKI",
      "--linear-state=Todo",
      "--no-local-worktrees",
      ...stateArgs,
    ],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(result.stdout);
  assert.equal(validateInput(snapshot), true, JSON.stringify(validateInput.errors));
  return { snapshot, file };
}

for (const format of ["canonical", "legacy"]) {
  test(`collector strips ${format} dependency lifecycle metadata from lookup references`, (t) => {
    const fixture = offlineCollector(t);
    const state =
      format === "canonical"
        ? {
            tickets: [
              { issueKey: "SKI-12", blockedBy: [{ issueKey: "SKI-11", stateType: "completed" }] },
            ],
          }
        : {
            tickets: [
              {
                identifier: "SKI-12",
                blockers: [{ identifier: "SKI-11", state: { type: "completed" } }],
              },
            ],
          };
    const { snapshot } = collectState(fixture, state);
    assert.deepEqual(snapshot.linear.identityDiagnostics, []);
    assert.deepEqual(snapshot.linear.candidateIssues, [
      { issueKey: "SKI-12" },
      { issueKey: "SKI-13" },
    ]);
    assert.ok(snapshot.linear.issueMetadata.some((issue) => issue.issueKey === "SKI-11"));
    assert.ok(!snapshot.linear.issues.some((issue) => issue.issueKey === "SKI-11"));
    const calls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.filter((call) => call.type === "lookup" && call.id === "SKI-11").length, 1);
  });
}

test("collector accepts --state=file and hydrates its references before planning", (t) => {
  const fixture = offlineCollector(t);
  const { snapshot, file } = collectState(
    fixture,
    {
      dispatches: [
        {
          issueUuid: lookupUuid,
          sessionId: "worker-12",
          state: "running",
          footprint: ["src/worker.ts"],
        },
      ],
    },
    "equals",
  );
  assert.ok(snapshot.linear.issueMetadata.some((issue) => issue.issueUuid === lookupUuid));
  const input = path.join(fixture.dir, "snapshot.json");
  writeFileSync(input, JSON.stringify(snapshot));
  const planned = JSON.parse(
    execFileSync(process.execPath, [tickPlan, input, `--state=${file}`], {
      cwd: root,
      encoding: "utf8",
      env: fixture.env,
    }),
  );
  assert.ok(
    planned.holds.some(
      (hold) => hold.reason === "DELIVERY_ALREADY_ACTIVE" && hold.target === "ticket:SKI-12",
    ),
  );
  assert.ok(
    planned.actions.some(
      (action) => action.kind === "dispatch" && action.target === "ticket:SKI-13",
    ),
  );
});

test("missing scoped UUID preserves useful snapshot evidence and produces actionable planner holds", (t) => {
  const fixture = offlineCollector(t);
  const missingUuid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const { snapshot, file } = collectState(fixture, { scopeIssues: [{ issueUuid: missingUuid }] });
  assert.deepEqual(snapshot.linear.identityDiagnostics, [
    {
      code: "REFERENCED_ISSUE_NOT_FOUND",
      path: "--state/scopeIssues/0",
      issueUuid: missingUuid,
      blockingStarts: true,
    },
  ]);
  assert.equal(snapshot.baseline.green, true);
  assert.deepEqual(snapshot.linear.candidateIssues, [
    { issueKey: "SKI-12" },
    { issueKey: "SKI-13" },
  ]);
  assert.deepEqual(
    snapshot.linear.issueMetadata.map((issue) => issue.issueKey),
    ["SKI-12", "SKI-13"],
  );
  const input = path.join(fixture.dir, "snapshot.json");
  writeFileSync(input, JSON.stringify(snapshot));
  const result = spawnSync(process.execPath, [tickPlan, input, "--state", file, "--debug"], {
    cwd: root,
    encoding: "utf8",
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  const planned = JSON.parse(result.stdout);
  assert.ok(!planned.actions.some((action) => action.kind === "dispatch"));
  assert.ok(JSON.stringify(planned.warnings).includes(missingUuid));
  assert.ok(JSON.stringify(planned.warnings).includes("--state/scopeIssues/0"));
  assert.ok(JSON.stringify(planned.warnings).includes("REFERENCED_ISSUE_NOT_FOUND"));
});

for (const invalidArgs of [
  ["--state="],
  ["--state", "--no-local-worktrees"],
  ["--linear-team"],
  ["--linear-issue-key="],
]) {
  test(`collector rejects missing value ${invalidArgs.join(" ")} before either provider`, (t) => {
    const fixture = offlineCollector(t);
    const result = spawnSync(
      process.execPath,
      ["--import", fixture.preload, script, ...invalidArgs],
      { cwd: root, encoding: "utf8", env: fixture.env },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires a nonempty value|requires an argument|argument/);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(fixture.ghLog), false);
    assert.equal(existsSync(fixture.linearLog), false);
  });
}

test("terminal receipts for a deleted UUID skip alias lookup and preserve current ready dispatch", (t) => {
  const fixture = offlineCollector(t);
  const deletedUuid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const state = {
    dispatches: [
      { sessionId: "historical-returned", issueUuid: deletedUuid, returned: true },
      {
        sessionId: "current-live",
        issueUuid: lookupUuid,
        state: "running",
        footprint: ["src/current-worker.ts"],
      },
    ],
    ledgerDispatches: [{ sessionId: "historical-failed", issueUuid: deletedUuid, state: "failed" }],
    activeWork: [{ sessionId: "historical-completed", issueUuid: deletedUuid, state: "completed" }],
    workers: [{ sessionId: "historical-stopped", issueUuid: deletedUuid, stopped: true }],
  };
  const { snapshot, file } = collectState(fixture, state);
  const calls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(calls.filter((call) => call.type === "lookup" && call.id === deletedUuid).length, 0);
  assert.equal(calls.filter((call) => call.type === "lookup" && call.id === lookupUuid).length, 1);
  assert.deepEqual(snapshot.linear.identityDiagnostics, []);
  assert.deepEqual(snapshot.linear.candidateIssues, [
    { issueKey: "SKI-12" },
    { issueKey: "SKI-13" },
  ]);
  const input = path.join(fixture.dir, "snapshot.json");
  writeFileSync(input, JSON.stringify(snapshot));
  const planned = JSON.parse(
    execFileSync(process.execPath, [tickPlan, input, "--state", file], {
      cwd: root,
      encoding: "utf8",
      env: fixture.env,
    }),
  );
  assert.equal(planned.capacity.used, 1);
  assert.deepEqual(planned.warnings, []);
  assert.ok(
    planned.holds.some(
      (hold) => hold.target === "ticket:SKI-12" && hold.reason === "DELIVERY_ALREADY_ACTIVE",
    ),
  );
  assert.ok(
    planned.actions.some(
      (action) => action.target === "ticket:SKI-13" && action.kind === "dispatch",
    ),
  );
});

for (const mixedWorkers of [false, true]) {
  test(`collector retains canonical live UUID lookup beside ${mixedWorkers ? "a legacy worker in the same array" : "legacy PR evidence map aliases"}`, (t) => {
    const fixture = offlineCollector(t);
    const canonicalWorker = {
      sessionId: "canonical-live",
      issueUuid: lookupUuid,
      hasPr: true,
      prNumber: 22,
      footprint: ["src/canonical.ts"],
    };
    const state = {
      dispatches: [
        canonicalWorker,
        ...(mixedWorkers
          ? [
              {
                id: "legacy-live",
                issueId: "SKI-13",
                state: "running",
                footprint: ["src/legacy.ts"],
              },
            ]
          : []),
      ],
      pullRequests: [
        {
          number: 22,
          headSha: "head-22",
          state: "open",
          isDraft: true,
          changedFiles: 1,
          linkedIssues: [{ issueKey: "SKI-12" }],
          footprint: ["src/pr.ts"],
        },
      ],
      reviewDiffByPr: { "head-22": "same-diff" },
    };
    const { snapshot, file } = collectState(fixture, state);
    const calls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(
      calls.filter((call) => call.type === "lookup" && call.id === lookupUuid).length,
      1,
    );
    assert.ok(
      snapshot.linear.issueMetadata.some(
        (issue) => issue.issueUuid === lookupUuid && issue.issueKey === "SKI-12",
      ),
    );
    assert.deepEqual(snapshot.linear.identityDiagnostics, []);
    const input = path.join(fixture.dir, "snapshot.json");
    writeFileSync(input, JSON.stringify(snapshot));
    const plans = [false, true].map((debug) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [tickPlan, input, "--state", file, ...(debug ? ["--debug"] : [])],
          {
            cwd: root,
            encoding: "utf8",
            env: fixture.env,
          },
        ),
      ),
    );
    for (const planned of plans) {
      assert.equal(planned.capacity.used, mixedWorkers ? 2 : 1);
      assert.ok(
        planned.holds.some(
          (hold) => hold.target === "ticket:SKI-12" && hold.reason === "DELIVERY_ALREADY_ACTIVE",
        ),
      );
      assert.equal(
        planned.actions.some(
          (action) => action.target === "ticket:SKI-13" && action.kind === "dispatch",
        ),
        !mixedWorkers,
      );
      assert.deepEqual(planned.warnings, []);
    }
    for (const field of ["actions", "holds", "waits", "warnings", "capacity"])
      assert.deepEqual(plans[0][field], plans[1][field]);
  });
}

const prDiff = (line = "new") => `diff --git a/src/a.js b/src/a.js
index 7898192..3e75765 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1 +1 @@
-old
+${line}
`;

function reviewCollector(t, reviews = [], flags = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-review-collector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixtureFile = path.join(dir, "fixture.json");
  const log = path.join(dir, "requests.jsonl");
  const gh = path.join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env node
const { readFileSync, appendFileSync } = require("node:fs");
const fixture = JSON.parse(readFileSync(${JSON.stringify(fixtureFile)}, "utf8"));
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const endpoint = args.find(arg => arg.startsWith("repos/"));
if (endpoint?.includes("/files")) {
  process.stdout.write(JSON.stringify([[{ filename: "src/a.js", sha: fixture.blob ?? fixture.head,
    status: "modified", additions: 1, deletions: 1, changes: 2 }]]));
} else if (endpoint) {
  if (fixture.failDiff || endpoint.endsWith("...unavailable")) process.exit(1);
  process.stdout.write(fixture.diff);
} else {
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: {
    totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{
      number: 7, headRefOid: fixture.head, baseRefName: "main", changedFiles: 1,
      reviews: { nodes: fixture.reviews }, commits: { nodes: [] }
    }]
  } } } }));
}
`,
  );
  chmodSync(gh, 0o755);
  const collect = (overrides = {}) => {
    writeFileSync(
      fixtureFile,
      JSON.stringify({ head: "head", diff: prDiff(), reviews, ...overrides }),
    );
    return JSON.parse(
      execFileSync(
        process.execPath,
        [script, "--repo", "example/repo", "--no-local-worktrees", ...flags],
        {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
        },
      ),
    ).prs[0];
  };
  return { collect, calls: () => readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) };
}

test("patch-id survives a base merge outside a repository and changes with PR hunks", (t) => {
  const { collect } = reviewCollector(t);
  const original = collect();
  const baseMerged = collect({
    head: "base-merged-head",
    diff: prDiff()
      .replace("7898192..3e75765", "fffffff..eeeeeee")
      .replace("@@ -1 +1 @@", "@@ -4 +4 @@"),
  });
  const changed = collect({ head: "followup-head", diff: prDiff("followup") });
  assert.match(original.reviewDiffFingerprint, /^patch-id:[a-f0-9]{40}$/);
  assert.equal(original.reviewDiffFingerprint, baseMerged.reviewDiffFingerprint);
  assert.notEqual(original.reviewDiffFingerprint, changed.reviewDiffFingerprint);
});

test("the current fingerprint reads the diff pinned to the snapshot head", (t) => {
  const { collect, calls } = reviewCollector(t);
  collect({ head: "snapshot-head" });
  const diffRequests = calls()
    .filter((args) => args.includes("Accept: application/vnd.github.diff"))
    .map((args) => args.find((arg) => arg.startsWith("repos/")));
  assert.deepEqual(diffRequests, ["repos/example/repo/compare/main...snapshot-head"]);
});

test("unavailable GitHub diff falls back to the file-record fingerprint", (t) => {
  const { collect } = reviewCollector(t);
  const original = collect({ failDiff: true });
  assert.match(original.reviewDiffFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(original.reviewDiffFingerprint, collect({ failDiff: true }).reviewDiffFingerprint);
  assert.notEqual(
    original.reviewDiffFingerprint,
    collect({ failDiff: true, head: "other-blob" }).reviewDiffFingerprint,
  );
  // File records omit removed content, so the fallback never outlives its head.
  assert.notEqual(
    collect({ failDiff: true, blob: "same-blob" }).reviewDiffFingerprint,
    collect({ failDiff: true, blob: "same-blob", head: "rebased-head" }).reviewDiffFingerprint,
  );
});

test("collector retains bot comments and fingerprints only eligible historical reviews", (t) => {
  const review = (login, authorType, state, head) => ({
    author: { login, __typename: authorType },
    state,
    commit: { oid: head },
  });
  const { collect, calls } = reviewCollector(
    t,
    [
      review("human", "User", "APPROVED", "prior-head"),
      review("human", "User", "COMMENTED", "head"),
      review("failed-lookup", "User", "APPROVED", "unavailable"),
      review("at-head", "User", "APPROVED", "head"),
      review("changes", "User", "CHANGES_REQUESTED", "changes-head"),
      review("CodeRabbitAI[bot]", "Bot", "APPROVED", "prior-bot-head"),
      review("CodeRabbitAI[bot]", "Bot", "COMMENTED", "bot-head"),
      review("other-bot", "Bot", "APPROVED", "ignored-head"),
      review("second-bot", "Bot", "COMMENTED", "second-head"),
      review("imported", "Mannequin", "APPROVED", "head"),
    ],
    ["--hosted-review-bot", "coderabbitai", "--hosted-review-bot", "second-bot[bot]"],
  );
  const pr = collect();
  const latest = pr.latestReviews;
  assert.equal(latest.human.state, "APPROVED");
  assert.equal(latest.human.authorType, "User");
  assert.equal(latest.human.reviewDiffFingerprint, pr.reviewDiffFingerprint);
  assert.equal(latest["at-head"].reviewDiffFingerprint, pr.reviewDiffFingerprint);
  assert.equal(latest["CodeRabbitAI[bot]"].authorType, "Bot");
  assert.equal(latest["CodeRabbitAI[bot]"].state, "COMMENTED");
  assert.equal(latest["CodeRabbitAI[bot]"].reviewDiffFingerprint, pr.reviewDiffFingerprint);
  assert.equal(latest["second-bot"].reviewDiffFingerprint, pr.reviewDiffFingerprint);
  assert.equal("reviewDiffFingerprint" in latest["failed-lookup"], false);
  assert.equal("reviewDiffFingerprint" in latest["other-bot"], false);
  assert.equal(latest.imported.state, "APPROVED");
  assert.equal("authorType" in latest.imported, false);
  const endpoints = calls()
    .flat()
    .filter((arg) => arg.includes("/compare/"));
  assert.deepEqual(
    endpoints.sort(),
    ["head", "prior-head", "unavailable", "bot-head", "second-head"]
      .map((head) => `repos/example/repo/compare/main...${head}`)
      .sort(),
  );
  const query = calls()
    .flat()
    .find((arg) => arg.startsWith("query="));
  assert.match(query, /reviews\(last: 20\).*author \{ login __typename \}/);
});

test("single tick reads saved state once and matches the offline three-command pipeline", (t) => {
  const fixture = offlineCollector(t);
  const file = path.join(fixture.dir, "state.json");
  const configFile = path.join(fixture.dir, "planner.json");
  const reads = path.join(fixture.dir, "state-reads.log");
  const countReads = path.join(fixture.dir, "count-state-reads.mjs");
  const config = {
    repo: "zaks-io/skills",
    linearTeam: "SKI",
    linearRouteLabel: "zaks-io/skills",
    stateFile: file,
    branchPrefix: "codex/",
    workerConcurrencyCap: 2,
  };
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(file, JSON.stringify({ v: 3, repo: "zaks-io/skills" }));
  writeFileSync(
    countReads,
    `import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (...args) => { if (args[0] === ${JSON.stringify(file)}) fs.appendFileSync(${JSON.stringify(reads)},"read\\n"); return read(...args); };
syncBuiltinESMExports();`,
  );
  const tick = path.join(root, "skills/ziw-orchestrate/scripts/tick.mjs");
  const result = spawnSync(
    process.execPath,
    ["--import", fixture.preload, "--import", countReads, tick, "--config", configFile],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(readFileSync(reads, "utf8"), "read\n");
  const snapshotResult = spawnSync(
    process.execPath,
    ["--import", fixture.preload, script, "--config", configFile],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(snapshotResult.status, 0, snapshotResult.stderr);
  const snapshotFile = path.join(fixture.dir, "snapshot.json");
  writeFileSync(snapshotFile, snapshotResult.stdout);
  const pipeline = spawnSync(
    process.execPath,
    [tickPlan, snapshotFile, "--config", configFile, "--state", file],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(pipeline.status, 0, pipeline.stderr);
  const expected = JSON.parse(pipeline.stdout);
  const strip = (actions) =>
    actions.map(
      ({
        issueKey,
        ticketUrl,
        bodyFile,
        title,
        footprint,
        outOfScope,
        branch,
        brief,
        instruction,
        record,
        ...decision
      }) => decision,
    );
  assert.deepEqual(strip(plan.actions), strip(expected.actions));
  assert.deepEqual(plan.waits, expected.waits);
  assert.deepEqual(plan.holds, expected.holds);
  assert.ok(plan.actions.some((action) => action.record?.argv));
  const dispatchAction = plan.actions.find((action) => action.kind === "dispatch");
  assert.ok(dispatchAction.bodyFile, "tick writes sidecar body file by default");
  assert.match(
    dispatchAction.brief,
    new RegExp(dispatchAction.bodyFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  assert.match(readFileSync(dispatchAction.bodyFile, "utf8"), /## Outcome\nFix issue/);
  const aboveCap = spawnSync(
    process.execPath,
    [tick, "--config", configFile, "--worker-cap", "3"],
    { cwd: root, encoding: "utf8", env: fixture.env },
  );
  assert.equal(aboveCap.status, 1);
  assert.match(aboveCap.stderr, /no higher than the configured cap/);
});

test("tick-snapshot uses incremental disk cache across runs and supports --bodies-dir and --no-linear-cache", (t) => {
  const fixture = offlineCollector(t);
  const stateFile = path.join(fixture.dir, "state.json");
  const bodiesDir = path.join(fixture.dir, "bodies");
  writeFileSync(
    stateFile,
    JSON.stringify({
      v: 3,
      repo: "zaks-io/skills",
      tickets: [
        { issueKey: "SKI-12", blockedBy: [{ issueKey: "SKI-11", stateType: "completed" }] },
      ],
    }),
  );

  const runCollector = (extraArgs = []) => {
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        fixture.preload,
        script,
        "--repo",
        "zaks-io/skills",
        "--linear-team",
        "SKI",
        "--linear-state",
        "Todo",
        "--no-local-worktrees",
        "--state",
        stateFile,
        "--bodies-dir",
        bodiesDir,
        ...extraArgs,
      ],
      { cwd: root, encoding: "utf8", env: fixture.env },
    );
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(validateInput(parsed), true, JSON.stringify(validateInput.errors));
    return parsed;
  };

  // Run 1: cold cache resolves team, scans open issues, batch-fetches SKI-11, and writes sidecar bodies.
  const first = runCollector();
  assert.equal(first.linear.bodiesDir, bodiesDir);
  assert.equal(first.linear.issues[0].bodyFile, path.join(bodiesDir, "SKI-12.md"));
  assert.match(readFileSync(path.join(bodiesDir, "SKI-12.md"), "utf8"), /## Outcome\nFix issue/);
  const callsAfterFirst = readFileSync(fixture.linearLog, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(callsAfterFirst.filter((call) => call.type === "teams").length, 1);
  assert.equal(callsAfterFirst.filter((call) => call.type === "issues").length, 1);
  assert.equal(callsAfterFirst.filter((call) => call.type === "batchLookup").length, 1);

  // Run 2: warm cache skips teams, runs 1 delta query, and reuses cached same-team terminal SKI-11.
  const second = runCollector();
  assert.deepEqual(
    second.linear.issues.map((item) => item.issueKey),
    first.linear.issues.map((item) => item.issueKey),
  );
  const allCalls = readFileSync(fixture.linearLog, "utf8").trim().split("\n").map(JSON.parse);
  const secondCalls = allCalls.slice(callsAfterFirst.length);
  assert.equal(secondCalls.filter((call) => call.type === "teams").length, 0);
  assert.equal(secondCalls.filter((call) => call.type === "issues").length, 0);
  assert.equal(secondCalls.filter((call) => call.type === "batchLookup").length, 0);
  assert.equal(secondCalls.filter((call) => call.type === "delta").length, 1);

  // Run 3: --no-linear-cache forces a fresh team + full scan + lookup.
  runCollector(["--no-linear-cache"]);
  const thirdCalls = readFileSync(fixture.linearLog, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .slice(allCalls.length);
  assert.equal(thirdCalls.filter((call) => call.type === "teams").length, 1);
  assert.equal(thirdCalls.filter((call) => call.type === "issues").length, 1);
  assert.equal(thirdCalls.filter((call) => call.type === "delta").length, 0);

  // Run 4: changing LINEAR_API_KEY on the same endpoint and team isolates the cache.
  const callsBeforeSwitch = readFileSync(fixture.linearLog, "utf8").trim().split("\n").length;
  const switched = spawnSync(
    process.execPath,
    [
      "--import",
      fixture.preload,
      script,
      "--repo",
      "zaks-io/skills",
      "--linear-team",
      "SKI",
      "--linear-state",
      "Todo",
      "--no-local-worktrees",
      "--state",
      stateFile,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...fixture.env, LINEAR_API_KEY: "other-workspace-credential" },
    },
  );
  assert.equal(switched.status, 0, switched.stderr);
  const switchedCalls = readFileSync(fixture.linearLog, "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .slice(callsBeforeSwitch);
  assert.equal(switchedCalls.filter((call) => call.type === "teams").length, 1);
  assert.equal(switchedCalls.filter((call) => call.type === "issues").length, 1);
  assert.equal(switchedCalls.filter((call) => call.type === "delta").length, 0);
});

test("tick.mjs falls back to TMPDIR for default bodies when repo only ignores the state file", (t) => {
  const fixture = offlineCollector(t);
  const repoDir = path.join(fixture.dir, "repo");
  const ziwDir = path.join(repoDir, ".ziw");
  const stateFile = path.join(ziwDir, "state.json");
  const configFile = path.join(repoDir, "planner.json");
  execFileSync("git", ["init", "-q", repoDir], { encoding: "utf8" });
  writeFileSync(path.join(repoDir, ".gitignore"), ".ziw/state.json\n", "utf8");
  execFileSync("mkdir", ["-p", ziwDir]);
  writeFileSync(stateFile, JSON.stringify({ v: 3, repo: "zaks-io/skills" }));
  writeFileSync(
    configFile,
    JSON.stringify({
      repo: "zaks-io/skills",
      linearTeam: "SKI",
      linearRouteLabel: "zaks-io/skills",
      stateFile: ".ziw/state.json",
      branchPrefix: "codex/",
    }),
  );

  const tick = path.join(root, "skills/ziw-orchestrate/scripts/tick.mjs");
  const result = spawnSync(
    process.execPath,
    ["--import", fixture.preload, tick, "--config", "planner.json"],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  const dispatch = plan.actions.find((action) => action.kind === "dispatch");
  assert.ok(dispatch?.bodyFile, "dispatch still receives a sidecar body file");
  assert.equal(
    existsSync(path.join(ziwDir, "bodies")),
    false,
    "unignored .ziw/bodies directory is not created inside the repo",
  );
  assert.ok(
    dispatch.bodyFile.startsWith(fixture.dir),
    "default bodies fall back to TMPDIR when .ziw/bodies is not git-ignored",
  );

  // Reject --linear-cache colliding with --state before touching providers.
  const colliding = spawnSync(
    process.execPath,
    [
      "--import",
      fixture.preload,
      script,
      "--repo",
      "zaks-io/skills",
      "--state",
      stateFile,
      "--linear-cache",
      stateFile,
    ],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(colliding.status, 1);
  assert.match(colliding.stderr, /must not point to the planner state file/);

  // Reject overflowing --linear-cache-ttl.
  const badTtl = spawnSync(
    process.execPath,
    [
      "--import",
      fixture.preload,
      script,
      "--repo",
      "zaks-io/skills",
      "--linear-cache-ttl",
      "1e308",
    ],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(badTtl.status, 1);
  assert.match(badTtl.stderr, /--linear-cache-ttl/);

  // In-repo `..planner/` path, tracked sidecar file, and regular file at `.ziw/bodies` all fall back to TMPDIR.
  writeFileSync(path.join(repoDir, ".gitignore"), ".ziw/\n", "utf8");
  writeFileSync(path.join(ziwDir, "bodies"), "blocking regular file", "utf8");
  const blockedByFile = spawnSync(
    process.execPath,
    ["--import", fixture.preload, tick, "--config", "planner.json"],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(blockedByFile.status, 0, blockedByFile.stderr);
  const filePlan = JSON.parse(blockedByFile.stdout);
  assert.ok(
    filePlan.actions
      .find((action) => action.kind === "dispatch")
      .bodyFile.startsWith(path.join(fixture.dir, "ziw-bodies-")),
  );

  rmSync(path.join(ziwDir, "bodies"));
  execFileSync("mkdir", ["-p", path.join(repoDir, "..planner")]);
  const dotDotState = path.join(repoDir, "..planner", "state.json");
  writeFileSync(dotDotState, JSON.stringify({ v: 3, repo: "zaks-io/skills" }));
  writeFileSync(
    configFile,
    JSON.stringify({
      repo: "zaks-io/skills",
      linearTeam: "SKI",
      linearRouteLabel: "zaks-io/skills",
      stateFile: "..planner/state.json",
      branchPrefix: "codex/",
    }),
  );
  const dotDotTick = spawnSync(
    process.execPath,
    ["--import", fixture.preload, tick, "--config", "planner.json"],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(dotDotTick.status, 0, dotDotTick.stderr);
  assert.equal(existsSync(path.join(repoDir, "..planner", "bodies")), false);

  // Tracked file under `.ziw/bodies` forces TMPDIR fallback even though `.ziw/` is ignored.
  execFileSync("mkdir", ["-p", path.join(ziwDir, "bodies")]);
  writeFileSync(path.join(ziwDir, "bodies", "SKI-12.md"), "tracked", "utf8");
  execFileSync("git", ["add", "-f", ".ziw/bodies/SKI-12.md"], { cwd: repoDir });
  writeFileSync(
    configFile,
    JSON.stringify({
      repo: "zaks-io/skills",
      linearTeam: "SKI",
      linearRouteLabel: "zaks-io/skills",
      stateFile: ".ziw/state.json",
      branchPrefix: "codex/",
    }),
  );
  const trackedTick = spawnSync(
    process.execPath,
    ["--import", fixture.preload, tick, "--config", "planner.json"],
    { cwd: repoDir, encoding: "utf8", env: fixture.env },
  );
  assert.equal(trackedTick.status, 0, trackedTick.stderr);
  assert.equal(readFileSync(path.join(ziwDir, "bodies", "SKI-12.md"), "utf8"), "tracked");
  assert.ok(
    JSON.parse(trackedTick.stdout)
      .actions.find((action) => action.kind === "dispatch")
      .bodyFile.startsWith(path.join(fixture.dir, "ziw-bodies-")),
  );
});
