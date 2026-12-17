---
name: ziw-sync
description: Use to sync a stale branch before opening or updating a PR, when a user, ticket comment or PR says something landed, when a check or hook fails on untouched code, or after a long gap or context compaction.
argument-hint: "[ticket-id]"
---

# Sync

Bring the current work branch up to date and resume its task. Follow the
[workflow contract](../ziw-setup/references/workflow.md).

## Inputs

The work branch, repo config and optionally its ticket ID. Run commands from
the checkout with `$sync` set to this skill's [script](scripts/sync-digest.mjs).

## Steps

1. If the request names a ticket, run `node "$sync" digest --ticket KEY-123`
   with that ID on the first call. Otherwise run `node "$sync" digest` to
   use the inferred or recorded ticket. Use `--json` for full evidence and
   `recordArgs` if truncated. `no ticket` is normal. Rerun with `--ticket KEY-123` only
   if the branch has a ticket the digest missed. Return early only when the
   digest prints its single `up to date` line. Otherwise continue through step 7.
2. If there's a ticket, check it and new comments against the agreed scope
   first. If unavailable, read it once with the repo's tracker tool per
   workflow rule 8. Stop before merging if unreadable, closed, canceled,
   re-scoped or a comment changes scope. If PR overlap is unavailable,
   continue and include the reason in one line of the result.
   Read flagged instruction, dependency and CI changes.
3. Only when behind, inspect dirty files and checkpoint the branch's work in
   a Conventional Commits commit with hooks enabled. Stop for secrets or
   unrelated changes. Never stash. If a hook rejects the checkpoint, report
   the fetch and failure only. Require a clean tree before merging so
   `git merge --abort` restores the checkpoint.
4. Merge the fetched SHA with `git merge <sha>` if behind. Never rebase.
   Before resolving each conflict, read the incoming commit that caused it.
   Stop for incompatible behavior. Finish the merge after resolving.
5. Compare candidate additions. Matching paths, basenames or identical content
   suggest duplicates. For confirmed duplicates, use the landed version and
   remove the branch copy. If only an open PR has it, name the PR in one
   line and don't build on it.
6. Only if you merged, run the config's focused checks, even for a clean
   merge. Once they pass, commit any duplicate cleanup separately with a
   Conventional Commits message and hooks enabled. Verify the tree is clean.
7. Unless stopped, whenever the digest gives `record` arguments, run
   `node "$sync"` with those arguments before reporting, even without a merge.
   Never push or force-push. [Create PR](../ziw-pr/SKILL.md) owns pushing.

## Done

Report one line when current or clean. Otherwise report what merged, conflicts
resolved, duplicates removed, check results and the decision needed. Mention
outside work in one line. Never start it.
