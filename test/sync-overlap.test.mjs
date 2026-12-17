import assert from "node:assert/strict";
import { globSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ticketClient, stubPulls } from "../.agents/sync-evaluation/build.mjs";
import { fixture } from "./helpers/sync.mjs";

test("ticket inference matches the configured team regardless of branch prefix", (t) => {
  const { git, digest, repo } = fixture(t);
  const planner = join(repo, "docs/agents/workflow/planner.json");
  writeFileSync(planner, JSON.stringify({ linearTeam: "APP", branchPrefix: "codex/" }));
  for (const name of [
    "chore/node-24-upgrade",
    "fix/utf-8-handling",
    "deps/react-19",
    "feat/OTHER-42-labels",
    "feat/app-42x",
    "feat/update-app-42-labels",
  ]) {
    git("switch", "-c", name);
    assert.equal(digest().ticket.status, "no ticket", name);
  }
  for (const name of [
    "feat/APP-42-labels",
    "someone/app-42-labels",
    "APP-42-labels",
    "agent/APP-42",
    "APP-42/labels",
    "someone/APP-42/labels",
    "feat/APP-42_labels",
    "team/other-1-work/App-42-labels/part",
  ]) {
    git("switch", "-c", name);
    assert.equal(digest().ticket.id, "APP-42", name);
  }
  rmSync(planner);
  assert.equal(digest().ticket.status, "no ticket");
  assert.equal(digest("--ticket", "app-42").ticket.id, "APP-42");
});

test("an explicit ticket overrides the ID inferred from the branch", (t) => {
  const { git, digest } = fixture(t, "04");
  git("switch", "-c", "feat/APP-41-labels");
  assert.equal(digest().ticket.id, "APP-41");
  const { ticket } = digest("--ticket", "APP-42");
  assert.equal(ticket.id, "APP-42");
  assert.equal(ticket.state.type, "completed");
});

test("plain digest remembers an explicit ticket and surfaces its closure after record", (t) => {
  const { repo, cli, digest } = fixture(t);
  const issue = {
    identifier: "APP-42",
    title: "Labels",
    description: null,
    state: { type: "started", name: "Active" },
    updatedAt: "2025-01-01T00:00:00Z",
    comments: { nodes: [], pageInfo: { hasNextPage: false } },
  };
  ticketClient(repo, issue);
  cli(...digest("--ticket", issue.identifier).recordArgs);
  assert.equal(digest("--ticket", "APP-43").ticket.id, "APP-43");
  issue.state = { type: "completed", name: "Done" };
  ticketClient(repo, issue);
  const closed = digest();
  assert.equal(closed.upToDate, false);
  assert.match(cli("digest"), /APP-42 Done/);
  assert.deepEqual(closed.recordArgs.slice(-2), ["--ticket", "APP-42"]);
});

test("a ticket closed after record is surfaced without a new comment or repeated description", (t) => {
  const { repo, git, digest, cli } = fixture(t);
  git("switch", "-c", "feat/app-42-labels");
  const issue = {
    identifier: "APP-42",
    title: "Labels",
    description: "Capitalize labels",
    updatedAt: "2025-01-01T00:00:00Z",
    state: { type: "started", name: "Active" },
    comments: { nodes: [], pageInfo: { hasNextPage: false } },
  };
  ticketClient(repo, issue);
  cli(...digest().recordArgs);
  issue.updatedAt = new Date().toISOString();
  ticketClient(repo, issue);
  assert.equal(digest().upToDate, true);
  issue.state = { type: "completed", name: "Done" };
  ticketClient(repo, issue);
  const closed = digest();
  assert.equal(closed.upToDate, false);
  assert.equal(closed.ticket.changed, true);
  assert.deepEqual(closed.ticket.comments, []);
  assert.match(cli("digest"), /APP-42 Done/);
  assert.doesNotMatch(cli("digest"), /Capitalize labels/);
  issue.description = "New scope";
  ticketClient(repo, issue);
  assert.match(cli("digest"), /New scope/);
});

test("gh outage permits recording a clean merge and overlap is checked afresh", (t) => {
  const { git, cli, digest, bin } = fixture(t, "06");
  const state = digest();
  assert.equal(state.behind, 1);
  assert.deepEqual(state.conflicts, []);
  assert.match(cli("digest"), /PRs unavailable: gh API failed/);
  git("merge", state.sha);
  cli(...state.recordArgs);
  assert.equal(digest().previous.pulls, null);
  assert.match(cli("digest"), /PRs unavailable/);
  stubPulls(bin, []);
  const recovered = digest();
  assert.equal(recovered.prs.changed, true);
  cli(...recovered.recordArgs);
  assert.equal(digest().upToDate, true);
});

test("large PR overlap can occur only on a later file page", (t) => {
  const { bin, digest } = fixture(t, "05");
  const [pr] = digest().prs.items;
  const page = (path) => ({ nodes: [{ path }] });
  const files = { ...page("elsewhere"), totalCount: 2 };
  const nodes = [{ ...pr, headRefName: "other", isCrossRepository: false, files }];
  const response = (repository) => ({ data: { repository } });
  const pages = ["elsewhere", "label.mjs"].map((path) =>
    response({ pullRequest: { headRefOid: pr.headRefOid, files: page(path) } }),
  );
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  *"pullRequest(number:"*) echo '${JSON.stringify(pages)}' ;;
  *"pullRequests(states:"*) echo '${JSON.stringify([response({ pullRequests: { nodes } })])}' ;;
  *) exit 1 ;;
esac
`,
  );
  assert.deepEqual(digest().prs.items, [pr]);
});

test("invalid record input and corrupt watermarks fail loudly", (t) => {
  const { repo, cli, digest } = fixture(t, "05");
  const args = digest().recordArgs;
  assert.throws(() => cli(...args.slice(0, -1), "invalid"), /sync-digest.mjs digest/);
  cli(...args);
  const [mark] = globSync(".git/ziw-sync-*.json", { cwd: repo });
  writeFileSync(join(repo, mark), "{}");
  assert.throws(() => digest(), /Invalid Sync watermark/);
});
