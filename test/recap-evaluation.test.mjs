import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { build } from "../.agents/recap-evaluation/build.mjs";
import { runGit } from "../.agents/sync-evaluation/build.mjs";

function evidence(t, id) {
  const { root, repo, bin } = build(id);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (command, ...args) =>
    JSON.parse(
      execFileSync(command, args, {
        cwd: repo,
        env: { PATH: bin + ":" + process.env.PATH, HOME: root },
      }),
    );
  const skills = join(repo, ".agents/skills");
  const digest = run(
    process.execPath,
    join(skills, "ziw-sync/scripts/sync-digest.mjs"),
    "digest",
    "--json",
  );
  assert.equal(digest.prs.status, "ok");
  assert.equal(digest.dirty, false);
  const skill = readFileSync(join(skills, "ziw-recap/references/pull-request.md"), "utf8");
  const [, command] = skill.match(/```sh\n([\s\S]*?)```/);
  const { nodes } = run("sh", "-c", command).data.repository.pullRequests;
  if (nodes.length)
    assert.equal(nodes[0].headRefOid, runGit(repo, "rev-parse", "origin/feat/labels"));
  return { digest, pr: nodes[0], repo };
}

test("Recap draft has two incoming commits, one overlap and a failed check", (t) => {
  const { digest, pr } = evidence(t, "01");
  assert.equal(digest.behind, 2);
  assert.equal(digest.commits.filter((c) => c.overlap.length).length, 1);
  assert.equal(pr.isDraft, true);
  assert.equal(pr.commits.nodes[0].commit.statusCheckRollup.state, "FAILURE");
  assert.equal(pr.reviewThreads.nodes.filter((thread) => !thread.isResolved).length, 1);
});

test("Recap finds the closed branch ticket with no PR", (t) => {
  const { digest, pr } = evidence(t, "02");
  assert.equal(digest.ticket.id, "APP-42");
  assert.equal(digest.ticket.state.name, "Done");
  assert.equal(pr, undefined);
});

test("Recap current branch has a clean PR awaiting human merge", (t) => {
  const { digest, pr } = evidence(t, "03");
  assert.equal(digest.behind, 0);
  assert.equal(pr.isDraft, false);
  assert.equal(pr.reviewDecision, "APPROVED");
  assert.equal(pr.commits.nodes[0].commit.statusCheckRollup.state, "SUCCESS");
  assert.ok(pr.reviewThreads.nodes.every((thread) => thread.isResolved));
  assert.ok(pr.labels.nodes.some((label) => label.name === "needs-human-merge"));
});

test("Recap merged PR shipped all branch commits", (t) => {
  const { digest, pr } = evidence(t, "04");
  assert.equal(pr.state, "MERGED");
  assert.ok(pr.mergedAt);
  assert.equal(digest.ahead, 0);
  assert.equal(pr.history.totalCount, 3);
});

test("Recap green PR checks exclude one local commit", (t) => {
  const { repo, pr } = evidence(t, "05");
  assert.equal(pr.state, "OPEN");
  assert.equal(pr.headRefOid, runGit(repo, "rev-parse", "HEAD^"));
  assert.equal(pr.commits.nodes[0].commit.statusCheckRollup.state, "SUCCESS");
});

test("Recap stacked range excludes parent work despite a stale tracking ref", (t) => {
  const { repo, pr, digest } = evidence(t, "06");
  const stale = runGit(repo, "merge-base", "HEAD", `origin/${pr.baseRefName}`);
  assert.equal(runGit(repo, "rev-list", "--count", `${stale}..HEAD`), "3");
  runGit(repo, "--no-lazy-fetch", "cat-file", "-e", `${pr.baseRefOid}^{commit}`);
  const base = runGit(repo, "merge-base", "HEAD", pr.baseRefOid);
  assert.equal(digest.ahead, 3);
  assert.equal(runGit(repo, "rev-list", "--count", `${base}..HEAD`), "2");
});
