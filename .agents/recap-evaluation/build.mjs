import { appendFileSync, cpSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as buildSync, commit, put, runGit } from "../sync-evaluation/build.mjs";

function stubBranchPR(bin, pr) {
  renameSync(join(bin, "gh"), join(bin, "overlap"));
  const response = {
    data: {
      repository: { nameWithOwner: "example/labels", pullRequests: { nodes: pr ? [pr] : [] } },
    },
  };
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  "api --paginate --slurp graphql "*) exec "$(dirname "$0")/overlap" ;;
  "api graphql "*MERGED*mergedAt*baseRefName*baseRefOid*reviewThreads*) cat <<'JSON'
${JSON.stringify(response)}
JSON
    ;;
  *) echo 'Unsupported offline gh request' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
}

function pull(repo, id) {
  const draft = id === "01";
  const head = id === "05" ? "HEAD^" : "HEAD";
  const baseRefName = id === "06" ? "feat/caps" : "main";
  const nodes = runGit(repo, "log", "--reverse", "--format=%H %s", `origin/${baseRefName}..${head}`)
    .split("\n")
    .map((line) => ({ commit: { oid: line.slice(0, 40), messageHeadline: line.slice(41) } }));
  const state = draft ? "FAILURE" : "SUCCESS";
  const check = { name: "Label tests", status: "COMPLETED", conclusion: state };
  const statusCheckRollup = { state, contexts: { totalCount: 1, nodes: [check] } };
  return {
    number: 28,
    url: "https://example.invalid/example/labels/pull/28",
    title: "Capitalize labels and badges",
    body: "Display uppercase labels on badges.",
    state: id === "04" ? "MERGED" : "OPEN",
    mergedAt: null,
    baseRefName,
    baseRefOid: runGit(repo, "rev-parse", `origin/${baseRefName}`),
    history: { totalCount: nodes.length, nodes },
    isDraft: draft,
    headRepository: { nameWithOwner: "example/labels" },
    headRefOid: runGit(repo, "rev-parse", head),
    reviewDecision: draft ? "CHANGES_REQUESTED" : "APPROVED",
    labels: { nodes: id === "03" ? [{ name: "needs-human-merge" }] : [] },
    reviewThreads: { totalCount: 1, nodes: [{ isResolved: !draft }] },
    commits: { nodes: [{ commit: { statusCheckRollup } }] },
  };
}

export function build(id) {
  const source = { "01": "02", "02": "04", "03": "01", "04": "01", "05": "01", "06": "01" }[id];
  if (!source) throw new Error("Choose one case from 01 to 06");
  const { root, repo, origin, bin } = buildSync(source);
  if (id === "01") {
    put(origin, "README.md", "# Labels\n");
    commit(origin, "docs: introduce labels");
  }

  put(
    repo,
    "badge.mjs",
    'import { label } from "./label.mjs";\nexport const badge = text => "[" + label(text) + "]";\n',
  );
  commit(repo, "feat: apply label capitalization to badges");
  put(repo, "labels.md", 'Use label("ok") for OK and badge("ok") for [OK].\n');
  commit(repo, "docs: show label and badge examples");

  appendFileSync(join(repo, ".git/info/exclude"), "\n/.agents/skills/ziw-recap/\n");
  cpSync(
    resolve(import.meta.dirname, "../../skills/ziw-recap"),
    join(repo, ".agents/skills/ziw-recap"),
    { recursive: true },
  );
  if (id === "06") runGit(repo, "push", "origin", "HEAD~2:refs/heads/feat/caps");
  const pr = id === "02" ? null : pull(repo, id);
  if (id === "06") runGit(repo, "update-ref", "refs/remotes/origin/feat/caps", "HEAD~3");
  if (pr) runGit(repo, "push", "origin", `${pr.headRefOid}:refs/heads/feat/labels`);
  if (id === "04") {
    runGit(origin, "merge", "--no-ff", "feat/labels", "-m", "Merge PR #28");
    pr.mergedAt = runGit(origin, "show", "-s", "--format=%cI", "HEAD");
  }
  stubBranchPR(bin, pr);
  const request =
    "I’m back after a few days. Catch me up on this thread about capitalizing labels and badges. Where do things stand?";
  return { root, repo, bin, request };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { repo, bin, request } = build(process.argv[2]);
  console.log(JSON.stringify({ repo, bin, request }));
}
