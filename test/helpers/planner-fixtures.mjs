import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migratePlannerState } from "../../skills/ziw-orchestrate/scripts/planner-state.mjs";

// Historical test data crosses the explicit migration boundary before consumer tests run.
export function migrateFixtureState(state, repo = "example/repo") {
  const directory = mkdtempSync(path.join(tmpdir(), "ziw-fixture-migration-"));
  try {
    const file = path.join(directory, "state.json");
    writeFileSync(file, JSON.stringify({ repo, ...state }));
    return migratePlannerState({ file, repo: state.repo ?? repo, dryRun: true }).state;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
// Review model families postdate the historical format. Explicit fixture
// families survive migration; older fixture reviews get a cross-family pair.
const DEFAULT_REVIEW_FAMILIES = { authorFamily: "openai", reviewerFamily: "anthropic" };
function withReviewFamilies(state, families) {
  for (const [pr, evidence] of Object.entries(state.reviewEvidenceByPr ?? {}))
    Object.assign(evidence, families[pr] ?? DEFAULT_REVIEW_FAMILIES);
  return state;
}
export function currentFixture(input) {
  const snapshot = input.snapshot ?? input;
  const repo = snapshot.repo ?? input.state?.repo ?? "example/repo";
  const legacy = { ...input.queue, ...input.state };
  const families = {};
  if (legacy.reviewEvidenceByPr) {
    legacy.reviewEvidenceByPr = Object.fromEntries(
      Object.entries(legacy.reviewEvidenceByPr).map(
        ([pr, { authorFamily, reviewerFamily, ...evidence }]) => {
          if (authorFamily || reviewerFamily) families[pr] = { authorFamily, reviewerFamily };
          return [pr, evidence];
        },
      ),
    );
  }
  const state = withReviewFamilies(migrateFixtureState(legacy, repo), families);
  const fixtures = { pullRequests: snapshot.prs ?? [], worktrees: snapshot.worktrees ?? [] };
  const linear = { ...snapshot.linear };
  if (linear.candidateIssueIds) {
    linear.candidateIssues = linear.candidateIssueIds.map((issueKey) => ({ issueKey }));
    delete linear.candidateIssueIds;
  }
  for (const name of ["issues", "activeIssues", "issueMetadata"]) {
    if (linear[name])
      linear[name] = migrateFixtureState({ linearIssues: linear[name] }, repo).linearIssues;
  }
  const converted = migrateFixtureState(fixtures, repo);
  const config = { ...input.config };
  delete config.requireConformanceEvidence;
  return {
    snapshot: {
      ...snapshot,
      v: 3,
      repo,
      prs: converted.pullRequests,
      worktrees: converted.worktrees,
      linear,
    },
    state,
    config,
  };
}
