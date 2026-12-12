# Config template

Setup writes the Markdown below to `docs/agents/workflow/config.md` and the JSON
to `docs/agents/workflow/planner.json`. Fill only fields that apply. Record only
stable values: no secrets, status, or progress.

```markdown
# Workflow config

## Repo

- Default branch: main
- Branch prefix:
- Install:
- Focused checks:
- Full local gate:
- Required CI checks:
- Post-merge check:
- Production deploy: <how it happens>; requires explicit approval

## Planning

- Specs: <directory>
- Glossary: <path, or none>

## Tracker

- Provider and location: <for example, Linear team EXA, project Atlas>
- Route label: <owner/repo>
- States: workflow defaults, or each lifecycle step whose state differs
- Labels: <only names that differ from the workflow defaults>
- Estimates: <field, scale, and the largest estimate one ticket may carry; or
  none>
- Dependencies: <tracker blocking relation, or a body section>

## Workers

- Worker paths: <local worktree, remote agent, or both>
- Launch: <tool or command that starts a worker on one ticket>
- Follow-ups: <how to send a worker more instructions>
- Observe: <authoritative status source and the session, receipt, and run IDs it returns>
- Completion: <how results arrive; follow the runtime's wait or notification instructions>
- Continuation: <worker completion and code-host notifications that resume a tick>
- Recover: <how to retrieve status and results by saved ID after interruption>

## Ratchet

- Judges: <two or more models; default GPT-6.1 Sol high and Opus 5.5 high>
- Implementer: <model; default GPT-6.1 Sol high>
- Scheduled resume: <how a paused run wakes itself, or none>

## Review and merge

- Merge method: squash | merge | rebase
- Hosted reviewer: <name and trigger, or none>
- Planner state file: <path inside a git-ignored directory, such as `.ziw/state.json` with `.ziw/` ignored so sidecar bodies stay untracked>

## Friction

- Complaint tool: <tool name, or none>
```

```json
{
  "repo": "owner/repo",
  "linearTeam": "EXA",
  "linearRouteLabel": "owner/repo",
  "stateFile": ".ziw/state.json",
  "readyState": "Todo",
  "branchPrefix": "agent/",
  "mergeAuthority": "human",
  "hostedReviewBots": ["coderabbitai"],
  "workerConcurrencyCap": 2
}
```

`planner.json` holds the values the planner reads. Set `repo`, `linearTeam`,
`linearRouteLabel`, `stateFile`, and `branchPrefix` for the single tick command.
Relative config and state paths resolve against the current Git top-level.
Always set `readyState`,
`mergeAuthority`, and `hostedReviewBots` (or `"hostedReviewRiskTiers": []` with
no hosted reviewer). The other defaults match the contract: cap 3, in progress
`In Progress`, hosted review required at normal and high risk; set a field only when it
differs. Field names and types are in
[planner-input.schema.json](../../ziw-orchestrate/references/planner-input.schema.json).

`requireConformanceEvidence` is retired. The independent review verdict carries
conformance; do not add a separate planner gate.
