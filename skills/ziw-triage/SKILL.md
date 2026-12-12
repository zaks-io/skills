---
name: ziw-triage
description: Use for issue tracker triage of a project's selected ticket or queue, preparing single-PR tickets from repository evidence and routing decomposition or human decisions.
argument-hint: "[ticket|project|team|filter]"
---

# Triage

Prepare unclaimed tickets for Orchestrate and name the next owner for unresolved
work. Terms and labels follow the
[workflow contract](../ziw-setup/references/workflow.md).

## Inputs

The repo config and a selected ticket or queue scope. Queue scope defaults to
intake and ready states; include `Backlog` only when requested. Orchestrate's
`prepare-ticket` action selects exactly one ticket. Never expand that selection.

## Steps

1. Read the selected ticket's sidecar body if readable. Otherwise fetch it
   once per the workflow contract. For queues, save the scoped snapshot in a
   git-ignored directory:

   ```sh
   mkdir -p .ziw
   node <skill-dir>/../ziw-orchestrate/scripts/tick-snapshot.mjs \
     --config docs/agents/workflow/planner.json \
     --linear-states <scope states> \
     --bodies-dir .ziw/bodies > .ziw/triage-snapshot.json
   ```

   Read `.ziw/bodies/<KEY>.md` instead of calling `get_issue`. If collection
   fails or skips the tracker, read the scope once with tracker tools. Skip
   active tickets, tickets with PRs, duplicates, and out-of-scope tickets.

2. For a ticket with a clear outcome and acceptance criteria, inspect bounded,
   relevant repository code, tests, config, and existing commands to fill
   technical gaps such as Checks and Likely files, as the contract allows without
   spec approval. Derive details from evidence; never invent scope, acceptance
   criteria, or paths.

3. Give each prepared ticket one outcome:
   - `ready`: its body and labels are complete, including one risk label set by
     effect. Move it to the ready state with
     `ready-for-agent`, even when blocked.
   - `needs-slicing`: it genuinely needs multiple PRs and has a spec marked
     `Status: Ready for slicing`. Route to To Issues with the split reason and
     `needs-info`.
   - `needs-human`: product scope or another required decision remains unclear,
     including approval of a missing decomposition spec. Add `ready-for-human`
     and the exact question; never invent a spec.

   For either unresolved outcome, remove `ready-for-agent` and return the ticket
   to intake. Include the exact missing evidence when technical preparation
   cannot finish.

4. Before snapshot-based body edits, compare current and snapshot `updatedAt`.
   Re-read and reconcile any change. Combine body and evidenced metadata fixes
   in one update per ticket. Accept the reply unless `updatedAt` is missing or
   hasn't advanced, or returned fields contradict the edit. In those cases, re-read
   only that ticket once before any retry. If you cannot confirm the changes
   and a newer `updatedAt`, report uncertainty without replaying the patch.
5. For a queue, refresh its snapshot and run
   `<skill-dir>/../ziw-orchestrate/scripts/linear-dag-start.mjs` on it, or on the
   refreshed tracker JSON array. Report cycles and blockers with an owner.

## Rules

- Change only tickets in the requested scope.
- Don't close, cancel, reprioritize, or rewrite scope unless asked.
- If the tracker rate-limits you, stop all tracker calls and report the
  changes still pending.

## Done

Return each prepared ticket's identifier, `outcome` as `ready`, `needs-slicing`,
or `needs-human`, `reason`, and confirmed post-update `updatedAt`. Include changes,
exact questions, and next owners. Report skipped tickets separately without a
preparation outcome. Never report an unconfirmed revision as completed preparation.
