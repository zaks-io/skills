import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { build, runGit } from "../../.agents/sync-evaluation/build.mjs";

export function fixture(t, id = "01") {
  const context = build(id);
  const { root, repo, bin } = context;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = ".agents/skills/ziw-sync/scripts/sync-digest.mjs";
  const run = (...args) =>
    execFileSync(process.execPath, args, {
      cwd: repo,
      encoding: "utf8",
      stdio: "pipe",
      env: { PATH: bin + ":" + process.env.PATH, HOME: root },
    }).trim();
  const cli = (...args) => run(script, ...args);
  const digest = (...args) => JSON.parse(cli("digest", "--json", ...args));
  const git = (...args) => runGit(repo, ...args);
  return { ...context, run, cli, digest, git };
}
