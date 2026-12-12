import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const repo = "example/app";
const url = "https://github.com/example/app/pull/42";
const headSha = "reviewed-head";
const attachment = { url, issue: { identifier: "EXA-1" } };
const pr = {
  number: 42,
  url,
  title: "Fix log formatting",
  body: "",
  headRefName: "fix/log-format",
  headRefOid: headSha,
  baseRefName: "main",
  changedFiles: 1,
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  labels: { nodes: [] },
  reviews: {
    nodes: [
      {
        author: { login: "reviewer", __typename: "User" },
        state: "APPROVED",
        commit: { oid: headSha },
      },
      {
        author: { login: "reviewbot", __typename: "Bot" },
        state: "COMMENTED",
        commit: { oid: headSha },
      },
    ],
  },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
};

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir]);
  const file = (name) => path.join(dir, name);
  const config = {
    repo,
    linearTeam: "EXA",
    linearRouteLabel: repo,
    stateFile: file("state.json"),
    branchPrefix: "codex/",
    mergeAuthority: "agent",
    hostedReviewBots: ["reviewbot"],
  };
  writeFileSync(file("planner.json"), JSON.stringify(config));
  writeFileSync(
    file("state.json"),
    JSON.stringify({
      v: 3,
      repo,
      scopeIssues: [{ issueKey: "EXA-1" }, { issueKey: "EXA-2" }],
    }),
  );
  writeFileSync(
    file("gh"),
    `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const pr = JSON.parse(readFileSync(${JSON.stringify(file("pr.json"))}));
if (process.argv.includes("graphql"))
  console.log(JSON.stringify({ data: { repository: {
    defaultBranchRef: { name: "main", target: { oid: "base" } },
    pullRequests: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [pr] },
  } } }));
else if (process.argv.some(arg => arg.includes("/files?")))
  console.log('[[{"filename":"src/actual.ts"}]]');
else process.exit(1);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    file("linear.mjs"),
    `
import { readFileSync } from "node:fs";
const { pages, state } = JSON.parse(readFileSync(${JSON.stringify(file("linear.json"))}));
const issue = (identifier) => ({
  identifier, title: "Fix formatting", url: "https://linear.app/example/issue/" + identifier,
  description: "## Outcome\\nFix\\n## In scope\\nFix\\n## Out of scope\\nOther\\n## Acceptance criteria\\nWorks\\n## Checks\\npnpm test\\n## Dependencies\\nNone\\n## File footprint\\n- src/" + identifier + ".ts",
  state: identifier === "EXA-1" ? state : { name: "Todo", type: "unstarted" },
  labels: { nodes: ["kind-slice", "ready-for-agent", "risk-security-sensitive", "example/app"].map(name => ({name})) },
});
globalThis.fetch = async (_, options) => {
  const { query, variables } = JSON.parse(options.body);
  let data;
  if (query.includes("teams(first")) data = { teams: { nodes: [{ id: "team", key: "EXA" }] } };
  else if (query.includes("attachments(")) {
    if (JSON.stringify(variables.urls) !== JSON.stringify([${JSON.stringify(url)}])) throw Error("expected only the open PR");
    data = { attachments: pages[variables.after ?? 0] };
  } else if (variables.updatedAfter) data = { issues: { nodes: [], pageInfo: {hasNextPage: false} } };
  else data = { issues: { nodes: [issue("EXA-1"), issue("EXA-2")], pageInfo: {hasNextPage: false} } };
  return { ok: true, json: async () => ({ data }) };
};
`,
  );
  return ({
    change = {},
    state = { name: "Todo", type: "unstarted" },
    pages = [page([attachment])],
  } = {}) => {
    writeFileSync(file("pr.json"), JSON.stringify({ ...pr, ...change }));
    writeFileSync(file("linear.json"), JSON.stringify({ state, pages }));
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        file("linear.mjs"),
        path.resolve("skills/ziw-orchestrate/scripts/tick.mjs"),
        "--config",
        file("planner.json"),
        "--linear-cache",
        file("cache.json"),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          LINEAR_API_URL: "https://offline.invalid/graphql",
          LINEAR_API_KEY: "offline-fixture",
          PATH: dir + path.delimiter + process.env.PATH,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
}

const page = (nodes, endCursor = null) => ({
  nodes,
  pageInfo: { hasNextPage: Boolean(endCursor), endCursor },
});
const dispatched = (plan) => plan.actions.filter((a) => a.kind === "dispatch").map((a) => a.target);

test("a fresh attachment blocks duplicate work on a cached ticket and exposes the human approval", (t) => {
  const tick = fixture(t);
  const unrelated = page([
    { url: "https://github.com/example/other/pull/42", issue: { identifier: "EXA-2" } },
    { url: "https://github.com/example/app/pull/420", issue: { identifier: "EXA-1" } },
  ]);
  assert.deepEqual(dispatched(tick({ pages: [unrelated] })), ["ticket:EXA-1", "ticket:EXA-2"]);
  const plan = tick({ pages: [page(unrelated.nodes, "1"), page([attachment, attachment])] });
  assert.deepEqual(dispatched(plan), ["ticket:EXA-2"]);
  assert.ok(!plan.actions.some((a) => a.kind === "arm-auto-merge"));
  const handoff = plan.actions.find((a) => a.kind === "route-human-merge");
  assert.equal(handoff.targetState, "Ready to Merge");
  assert.deepEqual(JSON.parse(handoff.record.stdin).pullRequests[0].linkedIssues, [
    { issueKey: "EXA-1" },
  ]);
  const ticket = plan.tickets[0];
  assert.equal(ticket.reason, "HUMAN_MERGE_REQUIRED");
  assert.equal(ticket.owner, "human");
  assert.deepEqual(ticket.openPrs, [{ number: 42, url, branch: pr.headRefName, headSha }]);
  assert.match(handoff.detail, /high-risk/);
});

test("a routed PR keeps its approval wait visible and loses readiness when checks fail", (t) => {
  const tick = fixture(t);
  const change = { labels: { nodes: [{ name: "needs-human-merge" }] } };
  const plan = tick({ change, state: { name: "Ready to Merge", type: "started" } });
  assert.equal(plan.tickets[0].reason, "AWAITING_HUMAN_MERGE");
  assert.equal(plan.tickets[0].openPrs[0].url, url);
  assert.match(plan.waits.find((w) => w.target === "pr:42").detail, /high-risk/);
  const failed = tick({
    change: {
      ...change,
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
    },
  });
  assert.ok(failed.actions.some((a) => a.kind === "route-check-fix"));
  assert.ok(!failed.actions.some((a) => ["route-human-merge", "arm-auto-merge"].includes(a.kind)));
  assert.deepEqual(dispatched(failed), ["ticket:EXA-2"]);
});

test("incomplete attachment evidence cannot start a worker", (t) => {
  const tick = fixture(t);
  assert.throws(() => tick({ pages: [page([], "0")] }), /repeated pagination cursor/);
});
