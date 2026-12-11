import { migrateFixtureState, currentFixture } from "./helpers/planner-fixtures.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractLinearIssues,
  hasActiveClaim,
  hasOpenPr,
  linearDagStart as normalizedLinearDagStart,
} from "../skills/ziw-orchestrate/scripts/linear-dag-start.mjs";

import { normalizePlannerModel } from "../skills/ziw-orchestrate/scripts/planner-model.mjs";
const linearDagStart = (issues, config) =>
  normalizedLinearDagStart(
    normalizePlannerModel({
      snapshot: {
        v: 3,
        linear: {
          issues: migrateFixtureState({
            linearIssues: issues.map((issue) => ({
              ...issue,
              ...(typeof issue.openPr === "object"
                ? { openPr: issue.openPr?.state?.toLowerCase() === "open" }
                : {}),
            })),
          }).linearIssues,
        },
      },
      state: {},
    }).snapshot.linear.issues,
    config,
  );

import {
  linearDispatchScope,
  restrictLinearDag,
} from "../skills/ziw-orchestrate/scripts/dispatch-scope.mjs";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "skills", "ziw-orchestrate", "scripts", "linear-dag-start.mjs");
const tickPlanScript = path.join(root, "skills", "ziw-orchestrate", "scripts", "tick-plan.mjs");

function writeJson(input) {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-dag-"));
  const file = path.join(dir, "input.json");
  const source = Array.isArray(input) ? { issues: input } : input;
  const fixture = source.snapshot
    ? source
    : source.prs || source.state
      ? {
          ...source,
          snapshot: {
            v: 3,
            repo: "example/repo",
            prs: source.prs,
            linear: {
              issues: source.issues ?? source.linear?.issues ?? [],
              activeIssues: source.activeIssues,
            },
          },
        }
      : {
          snapshot: {
            v: 3,
            repo: "example/repo",
            linear: {
              ...source,
              issues: source.issues ?? source.nodes ?? source.linear?.issues ?? [],
            },
          },
        };
  writeFileSync(file, JSON.stringify(currentFixture(fixture)), "utf8");
  return file;
}

test("linearDagStart returns DAG starts and topological layers", () => {
  const output = linearDagStart([
    {
      identifier: "LIN-1",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
    },
    {
      identifier: "LIN-2",
      blockedBy: ["LIN-1"],
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
    },
    {
      identifier: "LIN-3",
      blockedBy: ["LIN-2"],
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
    },
  ]);

  assert.deepEqual(output.frontier, ["LIN-1"]);
  assert.deepEqual(output.starts, ["LIN-1"]);
  assert.deepEqual(output.readyStarts, ["LIN-1"]);
  assert.deepEqual(output.layers, [["LIN-1"], ["LIN-2"], ["LIN-3"]]);
  assert.deepEqual(output.cycles, []);
});

test("linearDagStart separates scoped roots from out-of-scope blockers", () => {
  const output = linearDagStart([
    {
      identifier: "LIN-1",
      blockedBy: ["EXT-1"],
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
    },
    {
      identifier: "LIN-2",
      blockedBy: ["LIN-1"],
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
    },
  ]);

  assert.deepEqual(output.roots, ["LIN-1"]);
  assert.deepEqual(output.frontier, []);
  assert.deepEqual(output.starts, []);
  assert.deepEqual(output.outOfScopeBlockers, [{ ticket: "LIN-1", blocker: "EXT-1" }]);
  assert.deepEqual(output.missingBlockers, [{ ticket: "LIN-1", blocker: "EXT-1" }]);
});

test("linearDagStart keeps graph frontier separate from startable starts", () => {
  const output = linearDagStart(
    [
      {
        identifier: "LIN-1",
        labels: ["kind-slice", "risk-normal", "ready-for-agent"],
        state: "Todo",
      },
      { identifier: "LIN-2", labels: ["kind-slice", "risk-normal", "needs-info"], state: "Todo" },
      { identifier: "LIN-3", labels: ["kind-epic", "ready-for-agent"], state: "Todo" },
      {
        identifier: "LIN-4",
        labels: ["kind-slice", "risk-normal", "ready-for-agent"],
        state: "Backlog",
      },
    ],
    { readinessLabels: ["ready-for-agent"] },
  );

  assert.deepEqual(output.frontier, ["LIN-1", "LIN-2", "LIN-3", "LIN-4"]);
  assert.deepEqual(output.starts, ["LIN-1"]);
  assert.deepEqual(output.readyStarts, ["LIN-1", "LIN-3"]);
  assert.deepEqual(
    Object.fromEntries(output.nodes.map((node) => [node.id, node.startableBlockers])),
    {
      "LIN-1": [],
      "LIN-2": ["missing readiness label"],
      "LIN-3": ["not kind-slice"],
      "LIN-4": ["not in configured startable state"],
    },
  );
});

test("linearDagStart respects configured ready states over defaults and broad state types", () => {
  const output = linearDagStart(
    ["Ready", "Todo", "Needs refinement"].map((state, index) => ({
      identifier: `LIN-${index + 1}`,
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state,
      stateType: "unstarted",
    })),
    { readyState: "Ready" },
  );

  assert.deepEqual(output.starts, ["LIN-1"]);
});

test("linearDagStart ignores non-agent readiness labels from broad config", () => {
  const output = linearDagStart(
    [
      {
        identifier: "LIN-1",
        labels: ["kind-slice", "risk-normal", "ready-for-human"],
        state: "Todo",
      },
      {
        identifier: "LIN-2",
        labels: ["kind-slice", "risk-normal", "ready-for-agent"],
        state: "Todo",
      },
    ],
    { readinessLabels: ["needs-info", "ready-for-agent", "ready-for-human"] },
  );

  assert.deepEqual(output.starts, ["LIN-2"]);
  assert.deepEqual(
    Object.fromEntries(output.nodes.map((node) => [node.id, node.startableBlockers])),
    {
      "LIN-1": ["missing readiness label"],
      "LIN-2": [],
    },
  );
});

test("linearDagStart ignores human assignees but excludes worker claims and open PRs", () => {
  const output = linearDagStart([
    {
      identifier: "LIN-1",
      assignee: "Isaac",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      stateType: "unstarted",
    },
    {
      identifier: "LIN-2",
      workerSession: "cursor-session",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      stateType: "unstarted",
    },
    {
      identifier: "LIN-3",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      prOpen: true,
      stateType: "unstarted",
    },
    {
      identifier: "LIN-4",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      stateType: "unstarted",
    },
  ]);

  assert.deepEqual(output.frontier, ["LIN-1", "LIN-2", "LIN-3", "LIN-4"]);
  assert.deepEqual(output.starts, ["LIN-1", "LIN-4"]);
});

test("linearDagStart blocks missing required estimates", () => {
  const output = linearDagStart(
    [
      {
        identifier: "LIN-1",
        labels: ["kind-slice", "risk-normal", "ready-for-agent"],
        state: "Todo",
      },
      {
        identifier: "LIN-2",
        estimate: 0,
        labels: ["kind-slice", "risk-normal", "ready-for-agent"],
        state: "Todo",
      },
      {
        identifier: "LIN-3",
        labels: ["kind-epic", "ready-for-agent"],
        state: "Todo",
      },
    ],
    { estimateRequired: true, readinessLabels: ["ready-for-agent"] },
  );

  assert.deepEqual(output.starts, ["LIN-2"]);
  assert.deepEqual(output.missingEstimates, [{ ticket: "LIN-1" }]);
  assert.deepEqual(
    Object.fromEntries(
      output.nodes.map((node) => [
        node.id,
        {
          estimate: node.estimate,
          hasEstimate: node.hasEstimate,
          requiresEstimate: node.requiresEstimate,
          blockers: node.startableBlockers,
        },
      ]),
    ),
    {
      "LIN-1": {
        estimate: null,
        hasEstimate: false,
        requiresEstimate: true,
        blockers: ["missing required estimate"],
      },
      "LIN-2": {
        estimate: 0,
        hasEstimate: true,
        requiresEstimate: true,
        blockers: [],
      },
      "LIN-3": {
        estimate: null,
        hasEstimate: false,
        requiresEstimate: false,
        blockers: ["not kind-slice"],
      },
    },
  );
});

test("linearDagStart reports dependency cycles", () => {
  const output = linearDagStart([
    { identifier: "LIN-1", blockedBy: ["LIN-2"] },
    { identifier: "LIN-2", blockedBy: ["LIN-1"] },
  ]);

  assert.deepEqual(output.starts, []);
  assert.deepEqual(output.layers, []);
  assert.deepEqual(output.cycles, ["LIN-1", "LIN-2"]);
});

test("linear-dag-start CLI accepts tick-snapshot envelopes", () => {
  const input = writeJson({
    linear: {
      issues: [
        {
          identifier: "LIN-1",
          labels: ["kind-slice", "risk-normal", "ready-for-agent"],
          stateType: "unstarted",
        },
        {
          identifier: "LIN-2",
          blockedBy: ["LIN-1"],
          labels: ["kind-slice", "risk-normal", "ready-for-agent"],
          stateType: "unstarted",
        },
      ],
    },
  });

  const output = JSON.parse(execFileSync("node", [script, input], { encoding: "utf8" }));

  assert.deepEqual(output.starts, ["LIN-1"]);
});

test("extractLinearIssues handles planner envelopes", () => {
  assert.deepEqual(
    extractLinearIssues({
      snapshot: { linear: { issues: [{ issueRef: "LIN-1" }] } },
    }),
    [{ issueRef: "LIN-1" }],
  );
});

test("extractLinearIssues merges active reconciliation targets and direct blockers", () => {
  assert.deepEqual(
    extractLinearIssues({
      linear: {
        issues: [{ issueRef: "LIN-1" }],
        activeIssues: [
          { issueRef: "LIN-2", blockedBy: ["LIN-3"] },
          { issueRef: "LIN-3" },
          { issueRef: "LIN-1" },
        ],
      },
    }),
    [{ issueRef: "LIN-1" }, { issueRef: "LIN-2", blockedBy: ["LIN-3"] }, { issueRef: "LIN-3" }],
  );
});

test("extractLinearIssues falls through a skipped Linear snapshot to state tickets", () => {
  assert.deepEqual(
    extractLinearIssues({
      snapshot: { linear: { skipped: "credential unavailable" } },
      state: { tickets: [{ issueRef: "LIN-1" }] },
    }),
    [{ issueRef: "LIN-1" }],
  );
});

test("tick-plan fails fast when input is missing", () => {
  const result = spawnSync("node", [tickPlanScript], { encoding: "utf8" });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /expected exactly one input/);
});

test("CLI reports an empty DAG as a successfully drained scope", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-dag-"));
  const file = path.join(dir, "input.json");
  writeFileSync(file, JSON.stringify({ issues: [] }), "utf8");

  const output = JSON.parse(execFileSync("node", [script, file], { encoding: "utf8" }));
  assert.equal(output.totalIssues, 0);
  assert.deepEqual(output.starts, []);
});

test("linearDagStart keeps raw duplicate blockers blocking until canonicalized", () => {
  const ready = { labels: ["kind-slice", "risk-normal", "ready-for-agent"], state: "Todo" };
  const output = linearDagStart([
    { identifier: "LIN-1", blockedBy: [{ id: "LIN-2", stateType: "duplicate" }], ...ready },
    { identifier: "LIN-3", blockedBy: [{ id: "LIN-4", stateType: "canceled" }], ...ready },
    { identifier: "LIN-5", stateType: "duplicate", ...ready },
  ]);

  assert.deepEqual(output.starts, ["LIN-3"]);
});

test("live PR collections block starts despite absent, false, or closed scalar PR evidence", () => {
  const ready = { labels: ["kind-slice", "risk-normal", "ready-for-agent"], state: "Todo" };
  const output = linearDagStart([
    { identifier: "LIN-1", pullRequests: [{ state: "OPEN" }], ...ready },
    {
      identifier: "LIN-2",
      openPr: false,
      prOpen: false,
      prState: "CLOSED",
      prs: [{ state: "open" }],
      ...ready,
    },
    {
      identifier: "LIN-3",
      openPr: false,
      openPullRequests: [{ state: "open" }],
      ...ready,
    },
    {
      identifier: "LIN-4",
      prState: "MERGED",
      openPrs: ["https://github.com/zaks-io/example/pull/4"],
      ...ready,
    },
    {
      identifier: "LIN-5",
      openPr: false,
      prs: [{ state: "closed" }, { mergedAt: "2026-10-05" }, null, false],
      ...ready,
    },
    { identifier: "LIN-6", openPr: { state: "open" }, ...ready },
  ]);

  assert.deepEqual(output.starts, ["LIN-5"]);
  assert.deepEqual(
    output.nodes.map((node) => node.openPr),
    [true, true, true, true, false, true],
  );
});

test("an explicitly false active-claim alias does not hide an assigned live worker", () => {
  const output = linearDagStart([
    {
      identifier: "LIN-1",
      labels: ["kind-slice", "risk-normal", "ready-for-agent"],
      state: "Todo",
      activeClaim: false,
      workerSession: "worker-1",
    },
  ]);

  assert.deepEqual(output.starts, []);
  assert.deepEqual(output.nodes[0].startableBlockers, ["active claim exists"]);
});

test("exported delivery predicates use the same scalar and collection rules as the DAG", () => {
  assert.equal(hasOpenPr({ openPr: false, prs: [{ state: "open" }] }), true);
  assert.equal(hasOpenPr({ openPr: false }), false);
  assert.equal(hasOpenPr({ openPr: { state: "open" } }), true);
  assert.equal(hasActiveClaim({ activeClaim: false, workerSession: "worker-1" }), false);
  assert.equal(hasActiveClaim({ activeClaim: true }), true);
});

test("normalized scope distinguishes unrestricted and empty candidate sets", () => {
  const issues = ["LIN-1", "LIN-2"].map((issueRef) => ({
    issueRef,
    state: "Todo",
    labels: ["kind-slice", "risk-normal", "ready-for-agent"],
  }));
  const build = () => normalizedLinearDagStart(issues);
  assert.deepEqual(restrictLinearDag(build(), linearDispatchScope()).starts, ["LIN-1", "LIN-2"]);
  assert.deepEqual(
    restrictLinearDag(build(), linearDispatchScope({ linear: { candidateIssueRefs: [] } })).starts,
    [],
  );
  assert.deepEqual(
    restrictLinearDag(build(), linearDispatchScope({}, { scopeIssueRefs: [] })).starts,
    [],
  );
  assert.deepEqual(
    restrictLinearDag(
      build(),
      linearDispatchScope(
        { linear: { candidateIssueRefs: ["LIN-1", "LIN-2"] } },
        { scopeIssueRefs: ["LIN-2"] },
      ),
    ).starts,
    ["LIN-2"],
  );
});

test("DAG requires normalized identities and emits one ref for graph and output", () => {
  assert.throws(() => normalizedLinearDagStart([{ identifier: "LIN-1" }]), /issueRef is required/);
  const dag = normalizedLinearDagStart([
    { issueRef: "LIN-1", blockedByRefs: [] },
    { issueRef: "LIN-2", blockedByRefs: ["LIN-1"] },
  ]);
  assert.deepEqual(dag.layers, [["LIN-1"], ["LIN-2"]]);
  assert.ok(dag.nodes.every((node) => node.id === node.issueRef));
});

for (const delivery of [
  { state: { dispatches: [{ issueId: "LIN-1", sessionId: "live-session" }] } },
  { state: { workers: [{ issueId: "LIN-1", sessionId: "live-session" }] } },
  { prs: [{ number: 7, issueId: "LIN-1" }] },
  { state: { pullRequests: [{ number: 7, issueId: "LIN-1" }] } },
  { activeIssues: [{ identifier: "LIN-1", workerSession: "live-session" }] },
]) {
  test(`standalone DAG applies envelope delivery protection ${JSON.stringify(delivery)}`, () => {
    const input = {
      snapshot: {
        linear: {
          issues: [
            {
              identifier: "LIN-1",
              state: "Todo",
              labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            },
          ],
          ...(delivery.activeIssues ? { activeIssues: delivery.activeIssues } : {}),
        },
        ...(delivery.prs ? { prs: delivery.prs } : {}),
      },
      state: delivery.state ?? {},
    };
    const output = JSON.parse(
      execFileSync(process.execPath, [script, writeJson(input)], { encoding: "utf8" }),
    );
    assert.deepEqual(output.starts, []);
    assert.ok(output.nodes[0].activeClaim || output.nodes[0].openPr);
  });
}
