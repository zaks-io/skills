#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkout, collectBranch, git } from "./branch.mjs";
import { openPulls, ownTicket } from "./overlap.mjs";

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const usage =
  "sync-digest.mjs digest [--ticket KEY-123] [--json] or use the record command from digest";

function branchTicket(branch) {
  const file = "docs/agents/workflow/planner.json";
  if (!existsSync(file)) return null;
  const { linearTeam, branchPrefix } = JSON.parse(readFileSync(file, "utf8"));
  const match = branch.match(/^(.+)\/([a-z][a-z0-9]*)-(\d+)-[^/]+$/i);
  if (!match || match[2].toUpperCase() !== linearTeam?.toUpperCase()) return null;
  if (branchPrefix && match[1] !== branchPrefix.replace(/\/+$/, "")) return null;
  return `${match[2]}-${match[3]}`;
}

const fingerprint = (value) => /^[a-f0-9]{64}$/.test(value);
const validMark = ({ sha, since, pulls, summary, description }) =>
  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(since) &&
  Number.isFinite(Date.parse(since)) &&
  (pulls === null || fingerprint(pulls)) &&
  ((summary === undefined && description === undefined) ||
    (fingerprint(summary) && fingerprint(description)));

function readMark(file) {
  if (!existsSync(file)) return null;
  try {
    const mark = JSON.parse(readFileSync(file, "utf8"));
    if (validMark(mark)) return mark;
  } catch {}
  throw new Error("Invalid Sync watermark in the Git directory");
}

function record(file, ticket, [sha, since, pulls, summary, description]) {
  const mark = { sha, since, pulls: pulls === "none" ? null : pulls, ticket, summary, description };
  if (!validMark(mark)) throw new Error(usage);
  git("merge-base", "--is-ancestor", sha, "HEAD");
  const temp = file + "." + process.pid;
  writeFileSync(temp, JSON.stringify(mark) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
  console.log("Sync recorded");
}

async function digest(repo, id, previous) {
  const since = new Date().toISOString();
  const branch = collectBranch(repo.defaultBranch);
  const last = previous?.ticket === id ? previous : null;
  const ticket = await ownTicket(id, last?.since);
  const hashes = [];
  if (ticket.status === "ok") {
    const summary = hash([ticket.state, ticket.title]);
    const description = hash(ticket.description);
    ticket.descriptionChanged = description !== last?.description;
    ticket.changed =
      ticket.descriptionChanged || summary !== last?.summary || ticket.comments.length > 0;
    hashes.push(summary, description);
  }
  const prs = openPulls(repo.branch, branch.footprint);
  const pulls = prs.status === "ok" ? hash(prs.items) : null;
  if (pulls) prs.changed = pulls !== (previous ? previous.pulls : hash([]));
  const available = ticket.status !== "unavailable" && pulls !== null;
  const upToDate = available && !branch.behind && !ticket.changed && !prs.changed;
  const recordArgs = upToDate ? null : ["record", branch.sha, since, pulls ?? "none", ...hashes];
  if (recordArgs && id) recordArgs.push("--ticket", id);
  return { ...repo, ...branch, previous, ticket, prs, upToDate, recordArgs };
}

function format(result) {
  const { branch, defaultBranch, ahead, behind, sha, ticket, prs, recordArgs } = result;
  const label = ticket.id ?? ticket.status;
  if (result.upToDate)
    return `${branch} up to date with origin/${defaultBranch}, ${label}, no new PR overlap`;
  const lines = [`${branch} vs origin/${defaultBranch} ${sha}, ${ahead} ahead, ${behind} behind`];
  if (ticket.status === "ok") {
    lines.push(
      `${label} ${ticket.state.name} (${ticket.state.type}) ${ticket.updatedAt} ${ticket.title}`,
    );
    for (const comment of ticket.comments) lines.push(`${comment.updatedAt} ${comment.body}`);
    if (ticket.descriptionChanged) lines.push(ticket.description || "No ticket description");
  } else lines.push(ticket.reason ? `${label} unavailable: ${ticket.reason}` : label);
  if (prs.reason) lines.push(`PRs unavailable: ${prs.reason}`);
  else if (!prs.items.length) lines.push("No overlapping PRs");
  else
    for (const pr of prs.items)
      lines.push(`#${pr.number} ${pr.title} ${pr.url} ${pr.overlap.join(", ")}`);
  if (result.conflicts.length) lines.push(`Predicted conflicts: ${result.conflicts.join(", ")}`);
  for (const pair of result.duplicates)
    lines.push(`Possible duplicate: ${pair.local} and ${pair.landed} (${pair.reasons.join(", ")})`);
  for (const c of result.commits) {
    const tags = [];
    if (c.overlap.length) tags.push("overlap: " + c.overlap.join(", "));
    if (c.alwaysRead.length) tags.push("always read: " + c.alwaysRead.join(", "));
    if (c.candidates.length) tags.push("duplicate candidate: " + c.candidates.join(", "));
    lines.push(`${c.sha.slice(0, 10)} ${c.subject} [${tags.join("] [")}]`);
  }
  if (result.otherCount) lines.push(`${result.otherCount} other commits`);
  const text = lines.map((line) => line.replace(/\s+/g, " ")).join("\n");
  if (text.length > 5500)
    return text.slice(0, 5500) + "\nTruncated. Read digest --json before proceeding.";
  return recordArgs ? text + "\nBefore reporting: " + recordArgs.join(" ") : text;
}

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: { json: { type: "boolean" }, ticket: { type: "string" } },
    });
  } catch {
    throw new Error(usage);
  }
  const {
    positionals: [command, ...rest],
    values,
  } = args;
  const repo = checkout();
  const id = (values.ticket ?? branchTicket(repo.branch))?.toUpperCase() ?? null;
  if (id !== null && !/^[A-Z][A-Z0-9]*-\d+$/.test(id)) throw new Error("Invalid ticket ID");
  const file = git("rev-parse", "--git-path", `ziw-sync-${hash(repo.branch)}.json`);
  if (command === "record" && (rest.length === 3 || (id && rest.length === 5)))
    return record(file, id, rest);
  if (command !== "digest" || rest.length) throw new Error(usage);
  const result = await digest(repo, id, readMark(file));
  console.log(values.json ? JSON.stringify(result) : format(result));
}

try {
  await main();
} catch (error) {
  console.error("sync-digest:", error.message);
  process.exitCode = 1;
}
