# Skill Distribution

Last researched: 2026-06-14

This repo is the upstream source for shared `ziw-*` workflow skills. Downstream
repos may still need committed project skill files because remote, cloud, and
issue-assigned workers often start from a fresh clone and cannot rely on a
human's global install.

## Source Findings

- Agent Skills are portable folders with `SKILL.md`, optional scripts,
  references, and assets. The format is designed for reusable, version-controlled
  procedural knowledge. Source:
  [Agent Skills overview](https://agentskills.io/home) and
  [specification](https://agentskills.io/specification).
- Codex reads repo skills from `.agents/skills` up the working tree, user skills
  from `$HOME/.agents/skills`, admin skills from `/etc/codex/skills`, and
  supports symlinked skill folders. Codex recommends plugins for reusable
  distribution beyond one repo. Source:
  [Codex Agent Skills](https://developers.openai.com/codex/skills).
- Claude Code treats standalone `.claude/` skills as personal or
  project-specific configuration. It recommends plugins when the same
  skills or agents are shared across projects, need namespacing, or need easier
  updates. Source:
  [Claude Code skills](https://code.claude.com/docs/en/skills) and
  [Claude Code plugins](https://code.claude.com/docs/en/plugins).
- The `npx skills` CLI installs to project scope by default, documents project
  skills as committed with the project and shared with the team, supports global
  installs for one user, recommends symlink installs when possible, and provides
  `npx skills update -p -y` for non-interactive project refreshes. Source:
  [vercel-labs/skills](https://github.com/vercel-labs/skills).

## Policy

Use project-scoped skills when the repo must be self-contained for teammates,
CI-like workers, issue-assigned agents, or cloud agents. Commit:

- `skills-lock.json`
- the canonical project skill directory, usually `.agents/skills`
- cross-agent symlinks, such as `.claude/skills/ziw-*` pointing at
  `.agents/skills/ziw-*`, when the target agent uses a different path

Use plugins or marketplaces when the client supports them and the goal is shared
cross-project distribution with versioned updates. This is the right direction
for Claude Code teams that can install a marketplace or plugin through project,
managed, or user settings. It is not a replacement for project-scoped skills
when the worker that needs the skill will only clone the target repo.

## Global installation

For managed workers, install the full set once under each account that runs
agents. Repeat this on new or rebuilt workers and when upstream changes. Use
the project mode above for workers that can only consume a clone.

```sh
npx --yes skills@1.7.0 add zaks-io/skills -g -a codex claude-code cursor --skill '*' -y
npx --yes skills@1.7.0 list -g
```

Check that both `~/.agents/skills` and `~/.claude/skills` resolve each
`ziw-*/SKILL.md`, including `ziw-setup/references/workflow.md` in the
same skill tree. Restart the agent session to refresh discovery. Run scripts
from the target checkout using the installed skill directory, for example
`node "$HOME/.agents/skills/ziw-orchestrate/scripts/tick.mjs" --config docs/agents/workflow/planner.json`.

When migrating a project, keep the install command and the project's own
settings in its workflow config. Switch adapters and worker prompts to skill
names. Remove only copies and links owned by `zaks-io/skills` and its entries
in `skills-lock.json`. Remove an empty lockfile. Keep project skills and
dependencies from other sources. Refresh global installs with the add command
so newly published skills are included. Check for retired names before removing
any global install.

## Update Flow

From this source repo, discover downstream repos with `skills-lock.json` entries
that reference `zaks-io/skills`:

```sh
pnpm skills:downstream
```

Open update PRs for downstream repos:

```sh
pnpm skills:downstream:update
```

The coordinator reconciles the complete published skill set using the pinned
`skills@1.7.0` CLI. It installs new skills, refreshes existing skills, and removes
retired skills from the selected source. Other sources remain unchanged. Agent
targets come from tracked project skill paths, not the operator's global installs.
It verifies lockfile hashes and installed files against the fetched GitHub source
commit before committing or publishing. This requires authenticated `gh` access.

`skills update -p -y` alone refreshes installed skills but does not add newly
published skills. Version 1.7.0 also retains retired skills in non-interactive
mode. Use this coordinator when refreshing the complete workflow skill set.

The coordinator reports which repos changed, failed, or already had matching
PRs. The update command creates temporary `git worktree` checkouts, commits the
generated skill refresh on deterministic daily branches, pushes those branches,
and opens or reuses GitHub PRs against the same base branch. PR bodies include `@coderabbitai ignore` so
CodeRabbit does not spend review quota on the mechanical refresh. Git commit and
push hooks always run; a failed install or requested check blocks publication.
With `--check`, the coordinator first runs the frozen install for the target's
`packageManager` field, or for its only lockfile (pnpm, bun, or npm). Lockfiles
from several managers without that field, or an unsupported manager, stop the
check. It then runs the repo's Full local gate, read from either the list form
or a `| Full gate |` table row outside fenced examples. If the install or gate
changes tracked or unignored files, the check fails, because the refresh commit
stages everything.
Incomplete targets make the batch exit nonzero, with all command output retained.

The worktree branches from a freshly fetched `origin/main` by default, falling
back to local `main` only when the repo has no remote, so the source checkout
can be dirty or stale without becoming the update base or being modified. Changed apply-only worktrees are kept for inspection; committed,
pushed, PR-created, and unchanged worktrees are removed unless
`--keep-worktree` is passed. Use `--base-ref <ref>` to choose another base and
`--worktree-root <path>` to choose the scratch location. Use `--in-place` only
when direct checkout mutation is intentional; dirty in-place checkouts are
skipped unless `--allow-dirty` is passed.

Use the lower-level script entrypoint for local-only branches or commits:

```sh
node scripts/update-downstream-skills.mjs --apply --commit
node scripts/update-downstream-skills.mjs --apply --check --trust-check-commands --commit
node scripts/update-downstream-skills.mjs --apply --repo ~/src/agent-paste --commit
```

`--check` runs the target repo's configured full local gate with shell behavior.
Use it only for downstream repos whose workflow config you trust, and pass
`--trust-check-commands` to make that explicit.

For downstream repos with `skills-lock.json`:

```sh
npx skills update -p -y
```

For first install or repos without a lockfile:

```sh
npx skills add zaks-io/skills
```

Then inspect `git status --short`, keep only the generated skill dependency diff
and any intentionally updated repo-local workflow config, run the target repo's
configured checks, and open one mechanical PR.

Do not hand-edit generated downstream `ziw-*` skill bodies. Fix the skill in
this repo, rerun the project updater in each target repo, and commit the
generated result.

## Done

A downstream skill refresh is done when the lockfile and project skill paths
match the intended upstream source, the repo-configured checks have run, and the
PR clearly says which source and command produced the update.
