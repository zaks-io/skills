---
name: ziw-recap
description: Use when the user asks where this thread or branch stands, what happened, or to be caught up after time away. Give a read-only recap.
---

# Recap

Catch the user up on one thread. Follow the
[workflow contract](../ziw-setup/references/workflow.md).

## Inputs

Only the current branch, its PR and its own ticket. Use the conversation
only for the user's stated intent and questions still awaiting their answer.

## Steps

1. From the checkout, run `node "$recap/../ziw-sync/scripts/sync-digest.mjs" digest --json`
   with `$recap` set to this skill's directory. Pass `--ticket KEY-123` if
   the request identifies the branch's ticket. The digest's fetch into the
   default branch's remote-tracking ref is the only allowed side effect.
   Never run Sync or `record`, edit files, commit, merge, push or write to
   a PR or ticket.
   The digest's `sha` is the default branch tip. Read local `HEAD` separately.
2. Read the [branch PR](references/pull-request.md) once to establish
   the comparison base, shipment and which commits the checks cover.
   If the digest found no ticket but the branch name, PR title or body
   identifies one, rerun the digest with `--ticket` and that ID.
3. Inspect `git log <base>..HEAD` and `git diff <base> HEAD`. Use the
   digest's base unless stacked. Verify completion claims against artifacts
   or label them unverified. Keep uncommitted work separate.

If the ticket is closed, cancelled or visibly re-scoped and work remains
unshipped, ask whether to continue or drop it first under **Waiting on you**.
That decision is the **Next step**. Never recommend Sync or further work
while it is pending.

Report unavailable or incomplete evidence with the reason. Never treat it as absence.

## Done

Use plain prose and short lists in this order, at most about 25 lines.
Skip emojis, internal terminology and IDs that don't help the user decide.

1. **Waiting on you**. Only decisions, approvals, merges and unanswered
   questions requiring the user. Say "Nothing" if none.
2. **Ticket and ask**. ID, title, state and one sentence describing the
   outcome. If no ticket was identified, say so and state the user's ask.
3. **Done on the branch**. Summarize outcomes in at most six bullets
   without padding or listing individual commits.
4. **PR**. Number, URL, open (draft or ready), merged or closed, checks,
   review state and unresolved thread count. Say "No PR" if none.
5. **Moved around it**. Give the default branch, count behind and count of
   incoming commits with nonempty `overlap`. Summarize ticket changes and
   overlapping open PRs. Without a prior ticket snapshot, report current
   state only. For active work behind the default branch, name Sync
   as the way to catch up.
6. **Next step**. One line. If everything shipped, say the work is
   complete and no further action is needed.
