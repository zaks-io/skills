import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

function run(args, env = process.env, allowed = [0]) {
  const { status, stdout } = spawnSync("git", args, {
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!allowed.includes(status)) throw new Error(`git ${args[0]} failed (exit ${status})`);
  return stdout;
}

export const git = (...args) => run(args).trimEnd();
const paths = (raw) => raw.split("\0").filter(Boolean);

export function checkout() {
  process.chdir(git("rev-parse", "--show-toplevel"));
  const branch = git("branch", "--show-current");
  if (!branch) throw new Error("Sync needs a checked out branch");
  const config = "docs/agents/workflow/config.md";
  const configured =
    existsSync(config) &&
    readFileSync(config, "utf8").match(
      /^(?:- Default branch:|\| Default branch \|)[ \t]+`?([^\s`|]+)/im,
    )?.[1];
  const name =
    configured ||
    run(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], undefined, [0, 1])
      .trim()
      .replace(/^refs\/remotes\/origin\//, "");
  if (!name || !run(["check-ref-format", "--branch", name], undefined, [0, 128]).trim())
    throw new Error("Cannot resolve default branch from workflow config or origin/HEAD");
  return { branch, defaultBranch: name };
}

const guidance =
  /(^|\/)(docs\/agents\/workflow|\.github\/(workflows|actions)|\.circleci|\.buildkite)\//;
const manifests =
  /^(AGENTS\.md|CLAUDE\.md|\.gitlab-ci\.ya?ml|Jenkinsfile|package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements.*\.txt|Pipfile|Cargo\.toml|go\.(mod|sum)|Gemfile|composer\.json|pom\.xml|build\.gradle(\.kts)?|[^/]+\.lock)$/;
const alwaysRead = (file) => guidance.test(file) || manifests.test(basename(file));

function incoming(range, footprint, duplicates) {
  const landed = new Set(duplicates.map((pair) => pair.landed));
  const commits = [];
  let otherCount = 0;
  const log = run([
    "log",
    "--format=%x00%x00%H%x00%s",
    "--name-only",
    "-z",
    "--no-renames",
    "--first-parent",
    "--diff-merges=first-parent",
    range,
  ]);
  for (const entry of log.split(/\0{2,}(?=[a-f0-9]{40,64}\0)/).filter(Boolean)) {
    const [sha, subject, ...names] = entry.split("\0");
    const files = names.filter(Boolean);
    if (files.length) files[0] = files[0].replace(/^\n/, "");
    const overlap = files.filter((file) => footprint.has(file));
    const instructions = files.filter(alwaysRead);
    const candidates = files.filter((file) => landed.has(file));
    if (overlap.length || instructions.length || candidates.length)
      commits.push({ sha, subject, files, overlap, alwaysRead: instructions, candidates });
    else otherCount++;
  }
  return { commits, otherCount };
}

function additions(base, tip, env) {
  const raw = paths(
    run(["diff", "--no-renames", "--diff-filter=A", "--raw", "--no-abbrev", "-z", base, tip], env),
  );
  const files = [];
  for (let i = 0; i < raw.length; i += 2)
    files.push({ path: raw[i + 1], blob: raw[i].split(" ")[3] });
  return files;
}

function duplicates(local, remote) {
  const byName = Map.groupBy(remote, (file) => basename(file.path));
  const byContent = Map.groupBy(remote, (file) => file.blob);
  const matches = [];
  for (const a of local) {
    const candidates = new Set([
      ...(byName.get(basename(a.path)) ?? []),
      ...(byContent.get(a.blob) ?? []),
    ]);
    for (const b of candidates) {
      const reasons = [];
      if (a.path === b.path) reasons.push("path");
      else if (basename(a.path) === basename(b.path)) reasons.push("basename");
      if (a.blob === b.blob) reasons.push("content");
      matches.push({ local: a.path, landed: b.path, reasons });
    }
  }
  return matches;
}

// Simulate a checkpoint without writing dirty file contents into the repository.
function predict(base, sha, dirty) {
  const directory = mkdtempSync(git("rev-parse", "--git-path", "ziw-sync-"));
  try {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "Sync prediction",
      GIT_AUTHOR_EMAIL: "sync@example.invalid",
      GIT_COMMITTER_NAME: "Sync prediction",
      GIT_COMMITTER_EMAIL: "sync@example.invalid",
      GIT_OBJECT_DIRECTORY: directory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: git(
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
      ),
      GIT_INDEX_FILE: join(directory, "index"),
    };
    let local = "HEAD";
    if (dirty) {
      copyFileSync(git("rev-parse", "--git-path", "index"), env.GIT_INDEX_FILE);
      run(["add", "-A"], env);
      const tree = run(["write-tree"], env).trim();
      local = run(["commit-tree", tree, "-p", "HEAD", "-m", "Sync prediction"], env).trim();
    }
    const result = run(
      ["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", local, sha],
      env,
      [0, 1],
    );
    return {
      conflicts: paths(result).slice(1),
      duplicates: duplicates(additions(base, local, env), additions(base, sha, env)),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function collectBranch(defaultBranch) {
  const ref = `refs/remotes/origin/${defaultBranch}`;
  git(
    "fetch",
    "--no-tags",
    "--no-write-fetch-head",
    "origin",
    `+refs/heads/${defaultBranch}:${ref}`,
  );
  const sha = git("rev-parse", ref);
  const base = git("merge-base", "HEAD", sha);
  const [ahead, behind] = git("rev-list", "--left-right", "--count", `HEAD...${sha}`)
    .split(/\s+/)
    .map(Number);
  const footprint = new Set(
    paths(run(["diff", "--no-renames", "--name-only", "-z", base, "HEAD"])),
  );
  const changes = paths(
    run(["--no-optional-locks", "status", "--porcelain=v1", "--no-renames", "-uall", "-z"]),
  );
  for (const change of changes) footprint.add(change.slice(3));
  const dirty = changes.length > 0;
  const prediction = behind ? predict(base, sha, dirty) : { conflicts: [], duplicates: [] };
  return {
    sha,
    base,
    ahead,
    behind,
    dirty,
    footprint: [...footprint],
    ...incoming(`${base}..${sha}`, footprint, prediction.duplicates),
    ...prediction,
  };
}
