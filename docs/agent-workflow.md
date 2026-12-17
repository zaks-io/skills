# Agent workflow details

Maintainer notes on how the workflow skills fit together. The contract agents
follow is [workflow.md](../skills/ziw-setup/references/workflow.md); it holds
the roles, lifecycle, states, labels, ticket body, and shared rules. Don't
repeat those here.

The research basis is [agent-delivery-research.md](agent-delivery-research.md).
The published skill surface and trim criteria are in
[skill-portfolio.md](skill-portfolio.md).

## Flow

1. `ziw-setup` writes `docs/agents/workflow/config.md` and `planner.json`.
2. `ziw-grill` settles a plan into a spec. The spec stays `Status: Draft`
   until the user approves `Status: Ready for slicing`.
3. `ziw-to-issues` slices a ready spec into one-PR tickets.
4. `ziw-triage` prepares clear tickets from repository evidence or routes them.
5. `ziw-orchestrate` is the delivery entrypoint for a selected backlog. It asks
   Triage to prepare incomplete tickets, starts `ziw-implement` workers, gets
   `ziw-code-review` reviews, and reconciles merges or hands PRs to a human.
6. `ziw-implement` delivers a ticket and opens the PR with `ziw-pr`.

`ziw-sync` refreshes a branch during long tasks and before Create PR ships
a branch that fell behind. The [digest](../skills/ziw-sync/scripts/sync-digest.mjs)
fetches the configured default branch or `origin/HEAD`. Run `digest --json`
for a read-only report including the branch footprint, relevant incoming
commits, predicted conflicts, candidate duplicates, overlapping open PRs and
the branch's own ticket. Linear uses the sibling Orchestrate client.

`ziw-recap` answers a returning user’s status question about one thread. It
reads the same digest, inspects the branch diff and checks the branch’s own
PR once. It leaves the branch and Sync watermark alone.

Only `record` writes the per-branch watermark in the worktree's Git directory.
It saves the observed default SHA and collection start time, plus fingerprints
of available ticket content, state and overlapping PRs. This preserves changes
during a merge and lets the next digest check unavailable sources afresh.

`ziw-debug` and `ziw-architecture` are standalone methods any role can use.

## Design rules

- **The scripts decide.** `tick.mjs` collects facts, plans, and enriches actions in one
  command. Its snapshot, planning, and DAG helpers compute capacity, collisions,
  review currency, and merge readiness. Skills execute action instructions and
  typed recording commands without restating that logic.
  [planner-internals.md](planner-internals.md) documents the scripts.
- **One home per rule.** A rule lives in one file. Shared rules live in the
  workflow contract; everything else lives in the one skill that uses it.
- **Unknown cases stop.** A skill doesn't enumerate edge cases. When the
  contract, config, and planner don't cover something, the agent stops and
  reports the decision it needs.
- **Config holds stable values only.** Progress, blockers, and CI or review
  status are read live, never cached in config.
