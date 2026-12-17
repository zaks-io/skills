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
2. Inspect `git log <base>..HEAD` and `git diff <base> HEAD` using the
   digest's base. Verify completion claims against artifacts or label them
   unverified. Keep uncommitted work separate.
3. Read the branch's own PR once with the repo's PR tool or this command.
   Match the head repository as well as the branch name. Distinguish
   checks on the PR head from local changes. Look for the human merge label.

   ```sh
   gh api graphql -F owner='{owner}' -F name='{repo}' -f branch="$(git branch --show-current)" -f query='
   query($owner:String!, $name:String!, $branch:String!) {
     repository(owner:$owner, name:$name) {
       nameWithOwner
       pullRequests(headRefName:$branch, states:OPEN, first:10) {
         nodes {
           number url isDraft headRepository { nameWithOwner } headRefOid reviewDecision
           labels(first:100) { nodes { name } }
           reviewThreads(first:100) { totalCount nodes { isResolved } }
           commits(last:1) { nodes { commit { statusCheckRollup {
             state contexts(first:100) { totalCount nodes {
               ... on CheckRun { name conclusion status }
               ... on StatusContext { context state }
             } }
           } } } }
         }
       }
     }
   }'
   ```

Report unavailable or incomplete evidence with the reason. Never treat it as absence.

## Done

Use plain prose and short lists in this order, at most about 25 lines.
Skip emojis, internal terminology and IDs that don't help the user decide.

1. **Waiting on you**. Only decisions, approvals, merges and unanswered
   questions requiring the user. Say "Nothing" if none.
2. **Ticket and ask**. ID, title, state and one sentence describing the
   outcome. For "No ticket", state the user's ask.
3. **Done on the branch**. Group commits into three to six outcome bullets.
   Don't pad or list commits.
4. **PR**. Number, URL, draft or ready, checks, review state and unresolved
   thread count, or no open PR yet.
5. **Moved around it**. Give the default branch, count behind and count of
   incoming commits with nonempty `overlap`. Summarize ticket changes and
   overlapping open PRs. Without a prior ticket snapshot, report current
   state only. If behind, name Sync as the way to catch up.
6. **Next step**. One line.
