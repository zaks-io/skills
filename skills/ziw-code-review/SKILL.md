---
name: ziw-code-review
description: Review a finished code change for bugs, scope drift, and unmet acceptance criteria. Use for an explicit review request or the one independent review a PR gets before it leaves draft or merges.
when_to_use: Use for explicit code review requests or deliberate workflow review handoffs. Do not auto-trigger because a commit was made or a PR changed.
argument-hint: "[branch|pr-url|range] [--submit]"
context: fork
agent: general-purpose
---

# Code review

Review the author's own diff and report what's wrong with it. Change nothing.
When to review, and what counts, follows the
[workflow contract](../ziw-setup/references/workflow.md#review).

## Inputs

A branch, PR, or commit range; its base; and the ticket or request that states
what it should do. Orchestrate also passes the diff fingerprint and, for a
delta review after a material change, the head to review changes since and the
earlier findings.

Review in a fresh session with none of the implementation conversation. If
your session isn't fresh, say so and stop.

## Steps

1. Fetch, then record the head SHA, base, and merge base. Review only
   `git diff <base>...<head>`; base-branch code and other people's work are out
   of scope. For a delta review, compare `git diff <base>...<deltaFrom>` with
   `git diff <base>...<head>` and review only what changed between them.
2. Read the ticket's acceptance criteria and the docs it cites.
3. Read the diff and the code around it. Look for bugs, missing criteria, and
   work outside the ticket's scope. For anything beyond a small, low-risk
   change, use the [review checklist](references/review-checklist.md).
4. Report a finding only when the diff causes it and you can show a concrete
   failure path from the source. Never report style, naming, preferences, or
   pre-existing problems. Don't repeat earlier findings the author fixed or
   declined unless this delta reintroduces the defect.
5. Run cheap, focused checks when they settle a question.
6. Fill in the criteria table and report.

With `--submit` and a GitHub PR, post the report as a PR review on the
reviewed head.

## Output

```markdown
## REVIEW REPORT

Scope: FULL | DELTA since <sha>
Reviewed head: <sha> Base: <sha> Fingerprint: <value or none>
Checks run: <commands and results, or none>

| Criterion | Evidence            | Verdict                    |
| --------- | ------------------- | -------------------------- |
| <text>    | <test or file:line> | PASS / FAIL / UNVERIFIABLE |

Findings:

- [P1] <path:line>: <bug and impact>
  Evidence: <how it fails>
  Fix: <smallest fix>

Verdict: APPROVE | NEEDS REVISION
```

A `FAIL` or `UNVERIFIABLE` row or any P0 or P1 finding means
`NEEDS REVISION`. An `UNVERIFIABLE` row names the evidence that would clear it.
P2 findings never block. For a tiny change, a three-line report is enough:
verdict, head, and findings or "No findings."

## Rules

- Never push.
- Don't delegate any part of the review.
