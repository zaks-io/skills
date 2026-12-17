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

1. Run `node "$sync" digest`. Supply `--ticket KEY-123` if the branch name
   lacks the ID. If up to date, return its one line and resume work.
   Use `--json` for full evidence and `recordArgs` if truncated.
2. Check the ticket and new comments against the agreed scope first. Stop
   before merging if closed, canceled, re-scoped or a comment changes scope.
   Report unavailable evidence and stop. Read the flagged instruction,
   dependency and CI changes.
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
6. Run the config's focused checks after merging, even for a clean merge.
   A rename can break callers.
7. On success run `node "$sync"` with the digest's printed `record` arguments.
   Never push or force-push. [Create PR](../ziw-pr/SKILL.md) owns pushing.

## Done

Report one line when current or clean. Otherwise report what merged, conflicts
resolved, duplicates removed, check results and the decision needed. Mention
outside work in one line. Never start it.
