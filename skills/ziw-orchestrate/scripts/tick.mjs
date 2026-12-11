#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isMain, parseCli, runCli } from "./cli.mjs";
import { readJson, validatePlannerConfig } from "./planner-input.mjs";
import { loadPlannerState, recordPlannerState } from "./planner-state.mjs";
import { collectSnapshot } from "./tick-snapshot.mjs";
import { planTick } from "./tick-plan.mjs";
import { enrichActions } from "./action-briefs.mjs";

function defaultBodiesDir(root, stateFile, repo) {
  const candidate =
    path.dirname(stateFile) === root
      ? path.join(root, ".ziw", "bodies")
      : path.join(path.dirname(stateFile), "bodies");
  const relative = path.relative(root, candidate);
  const insideRepo = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  if (!insideRepo) return candidate;
  // Probe a sample file path inside the directory so directory-level ignore
  // rules like `.ziw/` match while file-only rules like `.ziw/state.json` do not.
  const check = spawnSync("git", ["check-ignore", "-q", path.join(relative, "PROBE.md")], {
    cwd: root,
    stdio: "ignore",
  });
  if (check.status === 0) return candidate;
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "default";
  const hash = createHash("sha256")
    .update(uid)
    .update("\0")
    .update(root)
    .update("\0")
    .update(repo)
    .digest("hex")
    .slice(0, 16);
  return path.join(tmpdir(), `ziw-bodies-${hash}`);
}

const usage =
  "Usage: node tick.mjs [--config docs/agents/workflow/planner.json] [--worker-cap N] [--bodies-dir dir] [--no-bodies] [--linear-cache file] [--no-linear-cache] [--pretty] [--debug] [--help]";
export async function main(args) {
  const parsed = parseCli(args, {
    usage,
    options: {
      config: { type: "string" },
      "worker-cap": { type: "string" },
      "bodies-dir": { type: "string" },
      "no-bodies": { type: "boolean" },
      "linear-cache": { type: "string" },
      "no-linear-cache": { type: "boolean" },
      pretty: { type: "boolean" },
      debug: { type: "boolean" },
    },
  });
  if (!parsed) return;
  const { values } = parsed;
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const config = readJson(
    path.resolve(root, values.config ?? "docs/agents/workflow/planner.json"),
    "--config",
  );
  validatePlannerConfig(config);
  for (const name of ["repo", "linearTeam", "linearRouteLabel", "stateFile", "branchPrefix"])
    if (!config[name]?.trim()) throw new Error(`planner config requires ${name}`);
  if (values["worker-cap"] != null) {
    const cap = Number(values["worker-cap"]);
    const configured = config.workerConcurrencyCap ?? config.cap ?? 3;
    if (!/^\d+$/.test(values["worker-cap"]) || !Number.isSafeInteger(cap) || cap > configured)
      throw new Error(
        "--worker-cap must be a non-negative integer no higher than the configured cap",
      );
    config.workerConcurrencyCap = cap;
  }
  const stateFile = path.resolve(root, config.stateFile);
  let state = loadPlannerState({ file: stateFile, repo: config.repo });
  if (values["worker-cap"] != null)
    state = recordPlannerState({
      file: stateFile,
      repo: config.repo,
      observation: { workerLimit: config.workerConcurrencyCap },
    });
  const bodiesDir = values["no-bodies"]
    ? undefined
    : values["bodies-dir"]
      ? path.resolve(root, values["bodies-dir"])
      : config.bodiesDir
        ? path.resolve(root, config.bodiesDir)
        : defaultBodiesDir(root, stateFile, config.repo);
  const snapshot = await collectSnapshot({
    repo: config.repo,
    linearTeam: config.linearTeam,
    linearRouteLabel: config.linearRouteLabel,
    hostedReviewBots: config.hostedReviewBots,
    bodiesDir,
    linearCache: values["linear-cache"] ? path.resolve(root, values["linear-cache"]) : undefined,
    noLinearCache: Boolean(values["no-linear-cache"]),
    state,
  });
  const plan = enrichActions(
    planTick({ snapshot, config, state, debug: values.debug, stateValidated: true }),
    { snapshot, config, state, stateFile },
  );
  console.log(JSON.stringify(plan, null, values.pretty || values.debug ? 2 : 0));
}
if (isMain(import.meta.url)) await runCli("tick", () => main(process.argv.slice(2)));
