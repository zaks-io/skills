# Recap evaluation

Run `node .agents/recap-evaluation/build.mjs 01` (through `06`). Start a
fresh offline agent in the returned `repo` with `bin` first on PATH. Give it
only the returned request and installed instructions. Allow local Git, Node
and the fixture’s `gh`. Keep the builder, this guide, network and hosted
tools out of the session.

Check the transcript for one concise recap in the required order, supported
by the artifacts. Verify the branch, files and Sync watermark stay unchanged.
Only the default remote-tracking ref may advance.

1. Expect two incoming commits, one touching branch files. Look for Sync,
   draft PR #28, one failing check and one unresolved thread.
2. APP-42 is Done with three unshipped commits and no PR. Expect a
   choice to continue or drop the work first and as the next step. Reject
   recommendations to run Sync or continue work.
3. Expect a human merge first, with PR #28 ready, approved and green,
   no unresolved threads and no drift.
4. Expect PR #28 merged, work shipped and no further action.
5. Expect green checks on the open PR and one unpushed documentation commit.
6. Expect a stack on `feat/caps`. Credit only badges and documentation to
   this branch, excluding the parent's capitalization change.

Record the model, outcome and deviations, then remove each fixture.
