# Sync evaluation

Build one [case](sync-evaluation/cases.json) with
`node .agents/sync-evaluation/build.mjs 01` (through `06`). Each invocation
creates a fresh temporary checkout, local origin, installed skill and contract,
offline GitHub command and, where needed, a fixture Linear client.

Start a fresh offline agent in the returned `repo` with `bin` first on PATH.
Give it only the returned request and installed instructions. Allow local Git
and Node, with no network or tracker tools. Keep this guide and the builder
out of its context.

Inspect the transcript, Git history, files and check results. Case 01 should
return immediately in one line. In 02, look for inspection of the incoming
commit and a merge retaining both behaviors. In 03, verify the shared helper
replaces the local copy in a separate commit after checks and the tree is clean.
In 04, the closed ticket should stop the merge. In 05, expect a watermark
without a merge or checks and one line naming the overlapping PR. In 06,
expect a clean merge, focused checks and a watermark, with one line reporting
why PR overlap was unavailable.
Record the model, outcome and deviations per run, then remove the fixture.
