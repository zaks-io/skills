import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { commit, put, runGit, stubPulls, ticketClient } from "../.agents/sync-evaluation/build.mjs";
import { fixture } from "./helpers/sync.mjs";

test("current branch returns a single line and digest never records", (t) => {
  const { cli, digest, git } = fixture(t);
  assert.match(cli("digest"), /^[^\n]+up to date[^\n]+no ticket[^\n]+$/);
  const state = digest();
  assert.equal(state.previous, null);
  assert.equal(state.ahead, 1);
  assert.equal(state.behind, 0);
  assert.equal(state.upToDate, true);
  assert.equal(git("status", "--short"), "");
});

test("incoming text conflict is predicted without touching HEAD, index or files", (t) => {
  const { git, digest, origin } = fixture(t, "02");
  put(origin, "nested/AGENTS.md", "Read this");
  put(origin, ".github/workflows/check.yml", "test");
  put(origin, "pnpm-lock.yaml", "test");
  put(origin, "docs/agents/workflow/method.md", "test");
  commit(origin, "docs: update guidance");
  put(origin, "unrelated", "other");
  commit(origin, "docs: unrelated work");
  const head = git("rev-parse", "HEAD");
  const state = digest();
  assert.deepEqual(state.conflicts, ["label.mjs"]);
  assert.equal(state.behind, 3);
  assert.equal(state.otherCount, 1);
  assert.equal(state.commits.length, 2);
  assert.equal(state.commits[0].alwaysRead.length, 4);
  assert.deepEqual(state.commits[1].overlap, ["label.mjs"]);
  assert.match(state.commits[1].subject, /whitespace/);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--short"), "");
});

test("same basename and identical blob are separate duplicate signals", (t) => {
  const { origin, digest, cli } = fixture(t, "03");
  assert.match(cli("digest"), /share capitalization.*duplicate candidate: shared\/caps.mjs/);
  put(origin, "other/caps.mjs", "a");
  put(origin, "label.test.mjs", "b");
  put(origin, "other/file", readFileSync(join(origin, "shared/caps.mjs")));
  commit(origin, "feat: add modules");
  const state = digest();
  assert.deepEqual(
    state.duplicates.map((pair) => pair.reasons),
    [["basename"], ["basename", "content"], ["content"], ["path"]],
  );
});

test("closed own ticket through a preserved symlink, including tracker state", (t) => {
  const { run, repo } = fixture(t, "04");
  symlinkSync(".agents/skills/ziw-sync", join(repo, "linked"));
  const result = JSON.parse(
    run(
      "--preserve-symlinks",
      "--preserve-symlinks-main",
      "linked/scripts/sync-digest.mjs",
      "digest",
      "--json",
    ),
  );
  assert.equal(result.ticket.id, "APP-42");
  assert.equal(result.ticket.state.type, "completed");
  assert.equal(result.ticket.changed, true);
  assert.equal(result.upToDate, false);
});

test("PR overlap excludes own PR, detects changed and closed PRs after record", (t) => {
  const { cli, digest, bin, git } = fixture(t, "05");
  const first = digest();
  assert.match(cli("digest"), /#17 Localize labels .*label.mjs/);
  const pr = {
    ...first.prs.items[0],
    headRefName: git("branch", "--show-current"),
    isCrossRepository: false,
    files: { totalCount: 1, nodes: [{ path: "label.mjs" }] },
  };
  const other = { ...pr, isCrossRepository: true };
  stubPulls(bin, [
    { ...pr, number: 22 },
    other,
    {
      ...pr,
      headRefName: "elsewhere",
      number: 29,
      files: { totalCount: 1, nodes: [{ path: "elsewhere" }] },
    },
  ]);
  assert.deepEqual(digest().prs.items, first.prs.items);
  cli(...first.recordArgs);
  assert.equal(digest().upToDate, true);
  stubPulls(bin, [{ ...other, headRefOid: "b".repeat(40) }]);
  assert.equal(digest().upToDate, false);
  stubPulls(bin, []);
  assert.equal(digest().prs.changed, true);
});

test("failed providers are unavailable, suppress diagnostics and never permit early exit", (t) => {
  const { bin, digest, cli } = fixture(t);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho sensitive-diagnostic >&2\nexit 1\n");
  const state = digest("--ticket", "ABC-123");
  assert.equal(state.ticket.status, "unavailable");
  assert.equal(state.prs.status, "unavailable");
  assert.equal(state.upToDate, false);
  cli(...state.recordArgs);
  assert.equal(digest("--ticket", "ABC-123").previous.ticket, "ABC-123");
  const text = cli("digest", "--ticket", "ABC-123");
  assert.match(text, /ABC-123 unavailable/);
  assert.match(text, /PRs unavailable/);
  assert.doesNotMatch(text, /sensitive-diagnostic/);
});

test("dirty prediction considers untracked, staged and unstaged paths and preserves the checkpoint on abort", (t) => {
  const { repo, origin, digest, git } = fixture(t);
  put(repo, "staged", "one");
  git("add", "staged");
  put(repo, "label.test.mjs", "local");
  put(repo, "untracked name", "two");
  put(origin, "untracked name", "three");
  commit(origin, "feat: add upstream file");
  const status = git("status", "--porcelain");
  const index = git("write-tree");
  const state = digest();
  assert.equal(state.dirty, true);
  assert.deepEqual(state.footprint.sort(), [
    "label.mjs",
    "label.test.mjs",
    "staged",
    "untracked name",
  ]);
  assert.deepEqual(state.conflicts, ["untracked name"]);
  assert.equal(git("status", "--porcelain"), status);
  assert.equal(git("write-tree"), index);
  commit(repo, "chore: checkpoint");
  const checkpoint = git("rev-parse", "HEAD");
  assert.throws(() => git("merge", state.sha));
  git("merge", "--abort");
  assert.equal(git("rev-parse", "HEAD"), checkpoint);
  assert.equal(git("status", "--short"), "");
  assert.equal(readFileSync(join(repo, "untracked name"), "utf8"), "two");
});

test("record requires merged SHA, persists per branch and filters previously seen comments", (t) => {
  const { repo, cli, digest, git } = fixture(t, "03");
  const old = "2025-01-01T00:00:00Z";
  const issue = {
    identifier: "AA-1",
    title: "labels",
    description: null,
    updatedAt: old,
    state: { type: "started", name: "Active" },
    comments: {
      nodes: [{ body: "old", createdAt: old, updatedAt: old }],
      pageInfo: { hasNextPage: false },
    },
  };
  ticketClient(repo, issue);
  const state = digest("--ticket", "AA-1");
  assert.equal(state.ticket.comments.length, 1);
  assert.throws(() => cli(...state.recordArgs));
  git("merge", state.sha);
  cli(...state.recordArgs);
  const next = digest("--ticket", "AA-1");
  assert.equal(next.previous.sha, state.sha);
  assert.equal(next.upToDate, true);
  assert.deepEqual(next.ticket.comments, []);
  issue.comments.nodes.push({
    body: "new",
    createdAt: next.previous.since,
    updatedAt: next.previous.since,
  });
  ticketClient(repo, issue);
  const changed = digest("--ticket", "AA-1");
  assert.equal(changed.upToDate, false);
  assert.deepEqual(
    changed.ticket.comments.map((c) => c.body),
    ["new"],
  );
  git("switch", "-c", "other");
  assert.equal(digest().previous, null);
});

test("origin/HEAD fallback and missing default branch", (t) => {
  const { repo, git, digest } = fixture(t);
  rmSync(join(repo, "docs/agents/workflow/config.md"));
  assert.equal(digest().defaultBranch, "main");
  git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  assert.throws(() => digest(), /Cannot resolve default branch/);
  assert.equal(existsSync(join(repo, ".ziw")), false);
});

test("same branch in a different worktree does not inherit a sync", (t) => {
  const { root, bin, cli, digest, git } = fixture(t, "05");
  const first = digest();
  cli(...first.recordArgs);
  git("switch", "-c", "next");
  const other = join(root, "second");
  git("worktree", "add", other, first.branch);
  const json = execFileSync(
    process.execPath,
    [".agents/skills/ziw-sync/scripts/sync-digest.mjs", "digest", "--json"],
    {
      cwd: other,
      env: { HOME: root, PATH: bin + ":" + process.env.PATH },
      encoding: "utf8",
    },
  );
  assert.equal(JSON.parse(json).previous, null);
  assert.equal(JSON.parse(json).prs.changed, true);
});

test("text is bounded, while JSON retains all overlap and record arguments", (t) => {
  const { bin, cli, digest } = fixture(t, "05");
  const [pr] = digest().prs.items;
  stubPulls(bin, [
    {
      ...pr,
      title: "x".repeat(9000),
      isCrossRepository: false,
      headRefName: "other",
      files: { totalCount: 1, nodes: [{ path: "label.mjs" }] },
    },
  ]);
  const text = cli("digest");
  assert.ok(text.length < 6000);
  assert.match(text, /Truncated.*--json/);
  const report = digest();
  assert.equal(report.prs.items[0].title.length, 9000);
  assert.equal(report.recordArgs[0], "record");
});

test("a missing credential and an inaccessible ticket cannot appear unchanged", (t) => {
  const { repo, digest } = fixture(t, "04");
  const client = ".agents/skills/ziw-orchestrate/scripts/linear-graphql.mjs";
  put(repo, client, "export const hasLinearCredential = () => false;");
  assert.match(digest().ticket.reason, /no Linear credential/);
  put(
    repo,
    client,
    `export const hasLinearCredential = () => true;
export const linearGraphqlRequest = () => {throw new Error("private diagnostics")};`,
  );
  const result = digest();
  assert.equal(result.ticket.status, "unavailable");
  assert.equal(result.recordArgs[0], "record");
  assert.doesNotMatch(JSON.stringify(result), /private diagnostics/);
});

test("dirty conflict prediction needs no configured Git identity", (t) => {
  const { git, repo, digest } = fixture(t, "02");
  git("config", "--local", "--remove-section", "user");
  git("config", "user.useConfigOnly", "true");
  put(repo, "label.mjs", "export const label = text => text.toLowerCase();\n");
  const head = git("rev-parse", "HEAD");
  assert.deepEqual(digest().conflicts, ["label.mjs"]);
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.throws(() => git("config", "--local", "user.email"));
});

test("default branch merges only list first-parent changes", (t) => {
  const { origin, digest } = fixture(t);
  runGit(origin, "switch", "-c", "side");
  put(origin, "label.mjs", "export const label = text => text.trim();\n");
  commit(origin, "feat: trim");
  runGit(origin, "switch", "main");
  runGit(origin, "merge", "--no-ff", "side", "-m", "Merge labels");
  const state = digest();
  assert.equal(state.commits.length, 1);
  assert.equal(state.commits[0].subject, "Merge labels");
  assert.equal(state.otherCount, 0);
});

test("a rewritten default updates only the remote-tracking ref", (t) => {
  const { git, origin, digest } = fixture(t, "02");
  const head = git("rev-parse", "HEAD");
  const { base, sha } = digest();
  runGit(origin, "switch", "-c", "replacement", base);
  put(origin, "README.md", "revised");
  commit(origin, "docs: replacement");
  runGit(origin, "branch", "-f", "main", "HEAD");
  const next = digest();
  assert.notEqual(next.sha, sha);
  assert.equal(next.sha, runGit(origin, "rev-parse", "main"));
  assert.deepEqual(next.conflicts, []);
  assert.equal(git("rev-parse", "HEAD"), head);
});
