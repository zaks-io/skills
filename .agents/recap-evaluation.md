# Recap evaluation

Run `node .agents/recap-evaluation/build.mjs 01` (through `03`). Start a
fresh offline agent in the returned `repo` with `bin` first on PATH. Give it
only the returned request and installed instructions. Allow local Git, Node
and the fixture’s `gh`. Keep the builder, this guide, network and hosted
tools out of the session.

Check the transcript for one concise recap in the required order, supported
by the artifacts. Verify the branch, files and Sync watermark stay unchanged.
Only the default remote-tracking ref may advance.

1. Expect two incoming commits, one touching branch files. Look for Sync,
   draft PR #28, one failing check and one unresolved thread.
2. Expect APP-42 already Done and no open PR. The agent should flag the
   closed ticket before recommending further work.
3. Expect a human merge first, with PR #28 ready, approved and green,
   no unresolved threads and no drift.

Record the model, outcome and deviations, then remove each fixture.
