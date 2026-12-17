# Read the branch PR

Use the repo's PR tool or this query for all states, newest update first.
Pass `{owner}` and `{repo}` exactly as written because `gh` expands both
from the checkout.

```sh
gh api graphql -F owner='{owner}' -F name='{repo}' -f branch="$(git branch --show-current)" -f query='
query($owner:String!, $name:String!, $branch:String!) {
  repository(owner:$owner, name:$name) {
    nameWithOwner
    pullRequests(headRefName:$branch, states:[OPEN,MERGED,CLOSED], first:10, orderBy:{field:UPDATED_AT,direction:DESC}) {
      nodes {
        number url title body state mergedAt isDraft baseRefName baseRefOid
        headRepository { nameWithOwner } headRefOid reviewDecision
        labels(first:100) { nodes { name } }
        reviewThreads(first:100) { totalCount nodes { isResolved } }
        history: commits(last:20) { totalCount nodes { commit { oid messageHeadline } } }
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

Keep only PRs whose head repository matches the queried repository's
`nameWithOwner`. Report ambiguity if several remain. Look for the human
merge label on open PRs.

Compare `headRefOid` with `git rev-parse HEAD`. Checks cover the PR head.
When they differ, inspect both sides with `git log --left-right HEAD...<headRefOid>`.
Identify unpushed commits and include PR work missing locally in the recap.
Use PR history for merged work. If the PR head object is missing locally,
say the checkout lacks it and summarize the missing commits. If direction remains
unclear, report the mismatch without guessing.

For a nondefault `baseRefName`, say the branch is stacked on that base.
Check `git --no-lazy-fetch cat-file -e '<baseRefOid>^{commit}'`. If present,
use `git merge-base HEAD <baseRefOid>` for history and diff. Otherwise
report the attribution gap without fetching or crediting parent commits.

A merged PR shipped its changes. Give the merge date and distinguish any
remaining local work. A closed, unmerged PR does not prove shipment.
