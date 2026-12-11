import { currentFixture, migrateFixtureState } from "./helpers/planner-fixtures.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, "skills", "ziw-orchestrate", "scripts", "tick-plan.mjs");

function runPlan(input) {
  input = currentFixture(input);
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-plan-"));
  const file = path.join(dir, "input.json");
  writeFileSync(file, JSON.stringify(input), "utf8");
  return JSON.parse(execFileSync("node", [script, file, "--debug"], { encoding: "utf8" }));
}

function runCompactPlan(input) {
  input = currentFixture(input);
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-compact-plan-"));
  const file = path.join(dir, "input.json");
  writeFileSync(file, JSON.stringify(input), "utf8");
  return JSON.parse(execFileSync("node", [script, file], { encoding: "utf8" }));
}

test("tick-plan advances PRs and fills worker slots in the same tick", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      generatedAt: "2026-07-22T21:02:00Z",
      baseline: { branch: "main", headSha: "main-head" },
      prs: [
        {
          number: 247,
          state: "open",
          labels: ["risk-low"],
          headSha: "pr-head",
          reviewDiffFingerprint: "reviewed-diff",
          isDraft: false,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
        },
      ],
    },
    config: {
      mergeAuthority: "agent",
      requireConformanceEvidence: false,
      workerConcurrencyCap: 2,
    },
    state: {
      reviewEvidenceByPr: {
        247: {
          hasReviewEvidence: true,
          reviewedDiffFingerprint: "reviewed-diff",
          independentReviewCount: 1,
          reviewedHeadSha: "pr-head",
          reviewVerdict: "Ready to Merge",
        },
      },
      startableTickets: [{ id: "MAIN-256", labels: ["risk-normal"], footprint: ["apps/web"] }],
    },
  });

  assert.deepEqual(output.capacity, { cap: 2, headroom: 2, used: 0 });
  assert.deepEqual(
    output.actions.map(({ target, kind }) => ({ target, kind })),
    [
      { target: "ticket:MAIN-256", kind: "dispatch" },
      { target: "pr:247", kind: "arm-auto-merge" },
    ],
  );
  assert.equal(output.wake.state, "act-now");
});

test("tick-plan reuses a current GitHub approval and merges without another review", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 241,
          state: "open",
          labels: ["risk-low"],
          headSha: "approved-head",
          changedFiles: 3,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "approved-head" },
          },
        },
      ],
      linear: { issues: [] },
    },
    config: { mergeAuthority: "agent", requireConformanceEvidence: false },
  });

  assert.deepEqual(
    output.actions.map(({ target, kind }) => ({ target, kind })),
    [{ target: "pr:241", kind: "arm-auto-merge" }],
  );
});

test("tick-plan reuses review when only the base changed and the reviewed diff is equivalent", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 242,
          state: "open",
          labels: ["risk-low"],
          headSha: "rebased-head",
          reviewDiffFingerprint: "same-reviewed-diff",
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
    },
    config: { mergeAuthority: "agent" },
    state: {
      reviewEvidenceByPr: {
        242: {
          reviewedHeadSha: "old-head",
          reviewedDiffFingerprint: "same-reviewed-diff",
          independentReviewCount: 1,
          reviewVerdict: "Ready to Merge",
        },
      },
    },
  });

  assert.equal(output.actions[0].kind, "arm-auto-merge");
  assert.equal(
    output.actions.some((action) => action.kind === "request-review"),
    false,
  );
});

test("optional hosted review state never parks an otherwise merge-ready PR", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 243,
          state: "open",
          labels: ["risk-low"],
          headSha: "approved-head",
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "approved-head" },
          },
        },
      ],
    },
    config: { mergeAuthority: "agent" },
    state: {
      hostedReviewByPr: {
        243: { recommended: true, hostedReviewPending: true, hostedReviewHeadSha: "approved-head" },
      },
    },
  });

  assert.equal(output.actions[0].kind, "arm-auto-merge");
  assert.equal(
    output.waits.some((wait) => wait.signal === "hosted-review"),
    false,
  );
});

test("tick-plan reuses a pending hosted review for an equivalent rebased diff", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 244,
          state: "open",
          labels: ["risk-normal"],
          headSha: "rebased-head",
          reviewDiffFingerprint: "stable-hosted-diff",
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "rebased-head" },
          },
        },
      ],
    },
    config: { mergeAuthority: "agent" },
    state: {
      hostedReviewByPr: {
        244: {
          required: true,
          hostedReviewPending: true,
          hostedReviewDiffFingerprint: "stable-hosted-diff",
        },
      },
    },
  });

  assert.equal(
    output.actions.some((action) => action.kind === "request-hosted-review"),
    false,
  );
  assert.deepEqual(output.waits, [
    { target: "pr:244", signal: "hosted-review", reason: "HOSTED_REVIEW_PENDING" },
  ]);
});

test("tick-plan requests hosted review again when the review-relevant diff changes", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 245,
          state: "open",
          labels: ["risk-normal"],
          headSha: "new-head",
          reviewDiffFingerprint: "new-hosted-diff",
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "new-head" },
          },
        },
      ],
    },
    config: { mergeAuthority: "agent" },
    state: {
      hostedReviewByPr: {
        245: {
          required: true,
          hostedReviewPending: true,
          hostedReviewDiffFingerprint: "old-hosted-diff",
          hostedReviewProvider: "Cursor Bugbot",
        },
      },
    },
  });

  assert.deepEqual(
    output.actions.find((action) => action.kind === "request-hosted-review"),
    {
      target: "pr:245",
      kind: "request-hosted-review",
      owner: "orchestrator",
      reason: "HOSTED_REVIEW_REQUIRED",
      idempotencyKey: "hosted-review:245:new-hosted-diff",
    },
  );
});

test("tick-plan conservatively normalizes hosted-review required aliases", () => {
  const scenarios = [
    {
      number: 246,
      hostedReview: {
        required: false,
        hostedReviewRequired: true,
        hostedReviewProvider: "Cursor Bugbot",
      },
    },
    {
      number: 247,
      hostedReview: {
        codeRabbitRequired: true,
        autoReviewMode: "disabled",
      },
    },
  ];

  for (const { number, hostedReview } of scenarios) {
    const output = runCompactPlan({
      snapshot: {
        repo: "zaks-io/mainstay",
        prs: [
          {
            number,
            state: "open",
            labels: ["risk-normal"],
            headSha: `head-${number}`,
            reviewDiffFingerprint: `diff-${number}`,
            changedFiles: 2,
            checks: { state: "SUCCESS", failed: [], pending: [] },
            latestReviews: {
              reviewer: { authorType: "User", state: "APPROVED", headSha: `head-${number}` },
            },
          },
        ],
      },
      config: { mergeAuthority: "agent" },
      state: { hostedReviewByPr: { [number]: hostedReview } },
    });

    assert.equal(
      output.actions.find((action) => action.kind === "request-hosted-review")?.idempotencyKey,
      `hosted-review:${number}:diff-${number}`,
    );
  }
});

test("tick-plan does not repeat a review request for an equivalent diff", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 242,
          state: "open",
          headSha: "new-head",
          reviewDiffFingerprint: "stable-diff",
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
      linear: { issues: [] },
    },
    config: { requireConformanceEvidence: false },
    state: {
      reviewRequestsByPr: {
        242: {
          headSha: "old-head",
          reviewDiffFingerprint: "stable-diff",
          status: "pending",
        },
      },
    },
  });

  assert.equal(
    output.actions.some((action) => action.kind === "request-review"),
    false,
  );
  assert.deepEqual(output.waits, [
    { target: "pr:242", signal: "review", reason: "REVIEW_IN_FLIGHT" },
  ]);
});

test("tick-plan uses the independent verdict without a second conformance gate", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 243,
          state: "open",
          labels: ["risk-low"],
          headSha: "reviewed-head",
          changedFiles: 1,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "reviewed-head" },
          },
        },
      ],
      linear: { issues: [] },
    },
    config: { mergeAuthority: "agent", requireConformanceEvidence: true },
  });

  assert.equal(
    output.actions.some((action) => action.kind === "request-review"),
    false,
  );
  assert.deepEqual(output.actions, [
    {
      target: "pr:243",
      kind: "arm-auto-merge",
      owner: "orchestrator",
      reason: "MERGE_READY",
    },
  ]);
});

test("tick-plan reconciles an empty PR instead of reviewing it", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 244,
          state: "open",
          headSha: "empty-head",
          changedFiles: 0,
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
      linear: { issues: [] },
    },
  });

  assert.deepEqual(output.actions, [
    {
      target: "pr:244",
      kind: "reconcile-empty-pr",
      owner: "orchestrator",
      reason: "EMPTY_DIFF",
    },
  ]);
});

test("tick-plan does not re-arm auto-merge on every tick", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 245,
          state: "open",
          labels: ["risk-low"],
          headSha: "approved-head",
          changedFiles: 2,
          autoMergeArmed: true,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "approved-head" },
          },
        },
      ],
      linear: { issues: [] },
    },
    config: { mergeAuthority: "agent", requireConformanceEvidence: false },
  });

  assert.deepEqual(output.actions, []);
  assert.deepEqual(output.waits, [
    { target: "pr:245", signal: "merge", reason: "AUTO_MERGE_ARMED" },
  ]);
});

test("tick-plan hash ignores collection time and declares parallel execution", () => {
  const base = {
    repo: "zaks-io/mainstay",
    prs: [],
    linear: { issues: [] },
  };
  const first = runCompactPlan({ snapshot: { ...base, generatedAt: "2026-07-22T01:00:00Z" } });
  const second = runCompactPlan({ snapshot: { ...base, generatedAt: "2026-07-22T01:05:00Z" } });

  assert.equal(first.snapshotHash, second.snapshotHash);
  assert.deepEqual(first.execution, {
    completion: "attempt-all-actions",
    mode: "parallel",
    lanes: ["dispatch", "pr"],
  });
  assert.equal(Number.isInteger(first.usage.elapsedMs), true);
  assert.equal(first.usage.outputBytes > 0, true);
  assert.equal(first.usage.estimatedOutputTokens > 0, true);
});

test("published tick-plan is self-contained", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-published-plan-"));
  try {
    const publishedSkill = path.join(dir, "ziw-orchestrate");
    cpSync(path.join(root, "skills", "ziw-orchestrate"), publishedSkill, { recursive: true });
    const input = path.join(dir, "input.json");
    writeFileSync(input, JSON.stringify({ snapshot: { v: 3, repo: "zaks-io/example", prs: [] } }));

    const output = JSON.parse(
      execFileSync("node", [path.join(publishedSkill, "scripts", "tick-plan.mjs"), input], {
        encoding: "utf8",
      }),
    );

    assert.deepEqual(output.capacity, { cap: 3, headroom: 3, used: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tick-plan reviews draft PRs without withholding worker dispatch", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          isDraft: true,
          headSha: "abc123",
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
    },
    config: { workerConcurrencyCap: 1 },
    state: {
      startableTickets: [{ id: "ZAK-1", labels: ["risk-normal"], footprint: ["src/a.ts"] }],
    },
  });

  assert.equal(output.nextAction, "dispatch-selected-work");
  assert.equal(output.footprint.prs, 1);
  assert.equal(output.decisions.dispatch.selected.length, 1);
  assert.deepEqual(
    output.actions.map((action) => action.kind),
    ["dispatch", "request-review"],
  );
});

test("tick-plan applies human merge label only with current review evidence", () => {
  const withoutEvidence = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          labels: ["risk-low"],
          isDraft: false,
          headSha: "abc123",
          reviewDiffFingerprint: "reviewed-diff",
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
    },
    config: { mergeAuthority: "human" },
  });
  const withEvidence = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          labels: ["risk-low"],
          isDraft: false,
          headSha: "abc123",
          reviewDiffFingerprint: "reviewed-diff",
          checks: { state: "SUCCESS", failed: [], pending: [] },
        },
      ],
    },
    config: { mergeAuthority: "human" },
    state: {
      reviewEvidenceByPr: {
        12: {
          hasReviewEvidence: true,
          reviewedDiffFingerprint: "reviewed-diff",
          independentReviewCount: 1,
          reviewedHeadSha: "ABC123",
          reviewVerdict: "Ready to Merge",
        },
      },
    },
  });

  assert.equal(withoutEvidence.decisions.humanMergeLabels[0].action, "LEAVE_UNCHANGED");
  assert.equal(withEvidence.decisions.humanMergeLabels[0].action, "APPLY_HUMAN_MERGE_PR_LABEL");
});

for (const riskField of ["labels", "issueLabels"]) {
  test(`tick-plan preserves ${riskField} when deciding merge authority`, () => {
    const output = runCompactPlan({
      snapshot: {
        repo: "zaks-io/example",
        prs: [
          {
            number: 12,
            state: "open",
            headSha: "reviewed-head",
            [riskField]: ["risk-security-sensitive"],
            checks: { state: "SUCCESS" },
            latestReviews: {
              reviewer: { authorType: "User", state: "APPROVED", headSha: "reviewed-head" },
            },
          },
        ],
      },
      config: { mergeAuthority: "agent", hostedReviewRiskTiers: [] },
    });
    assert.equal(
      output.actions.some(({ kind }) => kind === "arm-auto-merge"),
      false,
    );
    assert.equal(
      output.actions.some(({ kind }) => kind === "route-human-merge"),
      true,
    );
  });
}

test("tick-plan carries matched tracker risk labels into merge decisions", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          headRefName: "ski-12-security-fix",
          headSha: "reviewed-head",
          checks: { state: "SUCCESS" },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "reviewed-head" },
          },
        },
      ],
      linear: { issues: [{ identifier: "SKI-12", state: "In Review", labels: ["risk-schema"] }] },
    },
    config: { mergeAuthority: "agent", hostedReviewRiskTiers: [] },
  });
  assert.equal(
    output.actions.some(({ kind }) => kind === "arm-auto-merge"),
    false,
  );
  assert.equal(
    output.actions.some(({ kind }) => kind === "route-human-merge"),
    true,
  );
});

test("compact tick-plan includes label application and invalidation actions", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          labels: ["risk-low"],
          headSha: "reviewed-head",
          checks: { state: "SUCCESS" },
          latestReviews: {
            reviewer: { authorType: "User", state: "APPROVED", headSha: "reviewed-head" },
          },
        },
        {
          number: 13,
          state: "open",
          isDraft: true,
          labels: ["needs-human-merge"],
        },
      ],
    },
    config: { mergeAuthority: "human" },
    state: {
      reviewEvidenceChecks: [
        {
          ticket: "SKI-1",
          hasReviewEvidence: true,
          blockingFindings: true,
        },
      ],
    },
  });
  assert.equal(
    output.actions.some(
      ({ kind, target }) => kind === "apply-human-merge-pr-label" && target === "pr:12",
    ),
    true,
  );
  assert.equal(
    output.actions.some(
      ({ kind, target }) => kind === "clear-human-merge-pr-label" && target === "pr:13",
    ),
    true,
  );
  assert.equal(
    output.actions.some(
      ({ kind, target }) => kind === "clear-review-evidence" && target === "ticket:SKI-1",
    ),
    true,
  );
});

test("tick-plan selects only non-colliding dispatch work", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          headSha: "abc123",
          footprint: ["packages/ui"],
        },
      ],
    },
    config: { workerConcurrencyCap: 3 },
    state: {
      startableTickets: [
        { id: "ZAK-1", labels: ["risk-normal"], footprint: ["packages/ui/button.ts"] },
        { id: "ZAK-2", labels: ["risk-normal"], footprint: ["apps/web/routes/home.tsx"] },
      ],
    },
  });

  assert.deepEqual(output.decisions.dispatch.selected, [
    { id: "ZAK-2", issueRef: "ZAK-2", footprint: ["apps/web/routes/home.tsx"] },
  ]);
  assert.deepEqual(output.decisions.dispatch.deferred, [
    {
      id: "ZAK-1",
      issueRef: "ZAK-1",
      conflictsWith: 12,
      reason: "predicted file footprint collides with active or selected work",
    },
  ]);
});

test("tick-plan includes Linear DAG starts from snapshot issues", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      linear: {
        issues: [
          {
            identifier: "LIN-1",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
            footprint: ["src/one.ts"],
          },
          {
            identifier: "LIN-2",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
            blockedBy: ["LIN-1"],
          },
        ],
      },
    },
    config: { readinessLabels: ["ready-for-agent"] },
  });

  assert.deepEqual(output.decisions.linearDag.starts, ["LIN-1"]);
  assert.deepEqual(output.decisions.linearDag.readyStarts, ["LIN-1"]);
  assert.equal(output.counts.startableTickets, 1);
  assert.equal(output.counts.linearDagStarts, 1);
});

test("tick-plan keeps missing-estimate issues out of Linear DAG starts", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      linear: {
        issues: [
          {
            identifier: "LIN-1",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
          {
            identifier: "LIN-2",
            estimate: 2,
            footprint: ["src/two.ts"],
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
        ],
      },
    },
    config: { estimateRequired: true, readinessLabels: ["ready-for-agent"] },
  });

  assert.deepEqual(output.decisions.linearDag.starts, ["LIN-2"]);
  assert.deepEqual(output.decisions.linearDag.missingEstimates, [{ ticket: "LIN-1" }]);
  assert.equal(output.counts.startableTickets, 1);
});

test("tick-plan prepares DAG starts without a footprint before dispatch selection", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [
        {
          number: 12,
          state: "open",
          headSha: "abc123",
        },
      ],
      linear: {
        issues: [
          {
            identifier: "LIN-1",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
          {
            identifier: "LIN-2",
            labels: ["kind-slice", "risk-normal", "needs-info"],
            state: "Todo",
          },
          {
            identifier: "LIN-3",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Backlog",
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
  });

  assert.equal(output.nextAction, "advance-actions");
  assert.ok(
    output.actions.some(
      ({ target, kind }) => target === "ticket:LIN-1" && kind === "prepare-ticket",
    ),
  );
  assert.equal(output.counts.startableTickets, 0);
  assert.deepEqual(output.decisions.dispatch.deferred, []);
});

test("tick-plan dispatches Linear DAG starts with snapshot-derived footprints", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [],
      linear: {
        issues: [
          {
            identifier: "LIN-1",
            footprint: ["apps/api/src/index.ts"],
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
  });

  assert.equal(output.nextAction, "dispatch-selected-work");
  assert.deepEqual(output.decisions.dispatch.selected, [
    { id: "LIN-1", issueRef: "LIN-1", footprint: ["apps/api/src/index.ts"] },
  ]);
  assert.deepEqual(output.decisions.trackerStateUpdates, [
    { ticket: "LIN-1", targetState: "In Progress", timing: "before-dispatch" },
  ]);
});

test("tick-plan uses the configured in-progress state before dispatch", () => {
  const output = runPlan({
    snapshot: { v: 3, repo: "zaks-io/example", prs: [] },
    config: { workerConcurrencyCap: 1, inProgressState: "Started" },
    state: {
      startableTickets: [{ id: "ZAK-1", labels: ["risk-normal"], footprint: ["src/a.ts"] }],
    },
  });

  assert.deepEqual(output.decisions.trackerStateUpdates, [
    { ticket: "ZAK-1", targetState: "Started", timing: "before-dispatch" },
  ]);
});

test("tick-plan synthesizes active Linear claims before capacity selection", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [],
      worktrees: [
        {
          path: "/tmp/main-313",
          branch: "main-313-add-stripe-ingress",
        },
      ],
      linear: {
        activeIssues: [
          {
            identifier: "MAIN-313",
            state: "In Progress",
            stateType: "started",
            workerSession: "bc-313",
            worktree: "/tmp/main-313",
            footprint: ["apps/stripe-ingest"],
          },
          {
            identifier: "MAIN-317",
            state: "In Review",
            stateType: "started",
            workerSession: "bc-317",
            footprint: ["apps/web/routing"],
          },
          {
            identifier: "MAIN-319",
            state: "In Progress",
            stateType: "started",
            workerSession: "bc-319",
            footprint: ["apps/web/e2e"],
          },
        ],
        issues: [
          {
            identifier: "MAIN-320",
            footprint: ["docs/specs"],
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
  });

  assert.equal(output.nextAction, "wait-for-signal");
  assert.deepEqual(output.footprint, { dispatches: 3, previews: 0, prs: 0, total: 3 });
  assert.equal(output.counts.synthesizedDispatches, 3);
  assert.equal(output.decisions.dispatch.selected.length, 0);
  assert.deepEqual(
    output.decisions.activeDispatches.map(({ issueRef, source }) => ({ issueRef, source })),
    [
      { issueRef: "MAIN-313", source: "linear-active-claim" },
      { issueRef: "MAIN-317", source: "linear-active-claim" },
      { issueRef: "MAIN-319", source: "linear-active-claim" },
    ],
  );
});

test("tick-plan coalesces explicit same-session observations while an open PR retains the worker", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 190,
          state: "open",
          headRefName: "main-313-stripe-ingress",
        },
      ],
      linear: {
        activeIssues: [
          { identifier: "MAIN-313", workerSession: "bc-313", footprint: ["apps/stripe-ingest"] },
          { identifier: "MAIN-317", workerSession: "bc-317", footprint: ["apps/web/routing"] },
        ],
        issues: [
          {
            identifier: "MAIN-320",
            footprint: ["docs/specs"],
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
    state: {
      dispatches: [
        { id: "MAIN-313", issueId: "MAIN-313", sessionId: "bc-313", state: "running" },
        { id: "stale", issueId: "MAIN-999", state: "stopped" },
      ],
      activeWork: [
        { id: "MAIN-313", issueId: "MAIN-313", sessionId: "bc-313", state: "running" },
        { id: "MAIN-318", issueId: "MAIN-318", state: "running" },
      ],
    },
  });

  assert.deepEqual(output.footprint, { dispatches: 3, previews: 0, prs: 1, total: 4 });
  assert.equal(output.capacity.used, 3);
  assert.deepEqual(
    output.decisions.activeDispatches.map(({ issueRef, source }) => ({ issueRef, source })),
    [
      { issueRef: "MAIN-318", source: "local-active-work" },
      { issueRef: "MAIN-313", source: "ledger+local-active-work+linear-active-claim" },
      { issueRef: "MAIN-317", source: "linear-active-claim" },
    ],
  );
});

test("tick-plan preserves live footprints when enriching ledger dispatches", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [],
      linear: {
        activeIssues: [
          {
            identifier: "MAIN-313",
            stateType: "started",
            workerSession: "bc-313",
            footprint: ["apps/stripe-ingest"],
          },
        ],
        issues: [
          {
            identifier: "MAIN-320",
            state: "Todo",
            stateType: "unstarted",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            footprint: ["apps/stripe-ingest/routes"],
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
    state: {
      dispatches: [{ issueId: "MAIN-313", sessionId: "bc-313", state: "running" }],
    },
  });

  assert.deepEqual(output.decisions.activeDispatches[0].footprint, ["apps/stripe-ingest"]);
  assert.deepEqual(output.decisions.dispatch.selected, []);
  assert.deepEqual(output.decisions.dispatch.deferred, [
    {
      id: "MAIN-320",
      issueRef: "MAIN-320",
      conflictsWith: "MAIN-313",
      reason: "predicted file footprint collides with active or selected work",
    },
  ]);
});

test("tick-plan enriches open PR footprints from matching Linear claims", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [{ number: 313, state: "open", headRefName: "main-313-stripe-ingest" }],
      linear: {
        activeIssues: [
          {
            identifier: "MAIN-313",
            stateType: "started",
            workerSession: "bc-313",
            footprint: ["apps/stripe-ingest"],
          },
        ],
        issues: [
          {
            identifier: "MAIN-320",
            state: "Todo",
            stateType: "unstarted",
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            footprint: ["apps/stripe-ingest/routes"],
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 3, readinessLabels: ["ready-for-agent"] },
  });

  assert.deepEqual(output.decisions.dispatch.selected, []);
  assert.equal(output.decisions.dispatch.deferred[0].conflictsWith, 313);
});

test("tick-plan waits for active workers when the scoped queue is empty", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [],
      linear: {
        activeIssues: [
          { identifier: "MAIN-313", workerSession: "bc-313", footprint: ["apps/stripe-ingest"] },
        ],
        issues: [],
      },
    },
    config: { workerConcurrencyCap: 1 },
  });

  assert.equal(output.nextAction, "wait-for-signal");
  assert.equal(output.footprint.dispatches, 1);
});

test("tick-plan does not let a closed PR suppress an active claim", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 190,
          state: "closed",
          open: false,
          headRefName: "main-313-stripe-ingress",
        },
      ],
      linear: {
        activeIssues: [{ identifier: "MAIN-313", workerSession: "bc-313" }],
        issues: [{ identifier: "MAIN-313", state: "In Progress", stateType: "started" }],
      },
    },
  });

  assert.deepEqual(
    output.decisions.activeDispatches.map(({ issueRef }) => issueRef),
    ["MAIN-313"],
  );
  assert.equal(output.footprint.dispatches, 1);
  assert.equal(output.counts.openPrs, 0);
});

test("tick-plan reserves an abandoned worktree and blocks duplicate delivery without counting a worker", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      baseline: { branch: "main" },
      prs: [],
      worktrees: [
        {
          path: "/tmp/main-320",
          branch: "main-320-close-integration-seams",
          mergedIntoBaseline: false,
        },
      ],
      linear: {
        activeIssues: [],
        issues: [
          {
            identifier: "MAIN-320",
            footprint: ["docs/specs"],
            labels: ["kind-slice", "risk-normal", "ready-for-agent"],
            state: "Todo",
          },
        ],
      },
    },
    config: { workerConcurrencyCap: 1, readinessLabels: ["ready-for-agent"] },
  });

  assert.equal(output.nextAction, "stop-blocked");
  assert.deepEqual(output.decisions.dispatch.selected, []);
  assert.ok(output.decisions.linearDag.nodes[0].startableBlockers.includes("active claim exists"));
  assert.deepEqual(output.capacity, { cap: 1, headroom: 1, used: 0 });
  assert.deepEqual(output.footprint, { dispatches: 1, previews: 0, prs: 0, total: 1 });
  assert.deepEqual(output.decisions.activeDispatches, [
    {
      issueRef: null,
      workerRef: null,
      source: "local-worktree-unmerged",
      branch: "main-320-close-integration-seams",
      worktree: "/tmp/main-320",
      footprint: ["docs/specs"],
    },
  ]);
});

test("tick-plan counts an unmerged local worktree without an issue key", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      baseline: { branch: "main" },
      prs: [],
      worktrees: [
        {
          path: "/tmp/routing-fix",
          branch: "codex/routing-fix",
          headSha: "work-head",
          mergedIntoBaseline: false,
        },
      ],
    },
    config: { workerConcurrencyCap: 1 },
  });

  assert.equal(output.footprint.dispatches, 1);
  assert.deepEqual(output.decisions.activeDispatches, [
    {
      issueRef: null,
      workerRef: null,
      source: "local-worktree-unmerged",
      branch: "codex/routing-fix",
      worktree: "/tmp/routing-fix",
      footprint: [],
    },
  ]);
});

test("tick-plan ignores clean worktrees already merged into the baseline", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      baseline: { branch: "main" },
      prs: [],
      worktrees: [
        {
          path: "/tmp/main-101-old-fix",
          branch: "main-101-old-fix",
          headSha: "merged-head",
          dirty: false,
          mergedIntoBaseline: true,
        },
      ],
    },
    config: { workerConcurrencyCap: 1 },
  });

  assert.equal(output.footprint.dispatches, 0);
  assert.deepEqual(output.decisions.activeDispatches, []);
});

test("tick-plan ignores a clean worktree completed by a squash-merged PR", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      baseline: { branch: "main" },
      prs: [],
      worktrees: [
        {
          path: "/tmp/main-101-squash-merged",
          branch: "main-101-old-fix",
          headSha: "pre-squash-head",
          dirty: false,
          mergedIntoBaseline: false,
          completedByMergedPr: true,
        },
      ],
    },
    config: { workerConcurrencyCap: 1 },
  });

  assert.equal(output.footprint.dispatches, 0);
  assert.deepEqual(output.decisions.activeDispatches, []);
});

test("tick-plan retains an unmerged worktree reservation even when a PR shares its branch", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/mainstay",
      baseline: { branch: "main" },
      prs: [{ number: 190, state: "open", headRefName: "codex/routing-fix" }],
      worktrees: [
        {
          path: "/tmp/routing-fix",
          branch: "codex/routing-fix",
          headSha: "work-head",
          mergedIntoBaseline: false,
        },
      ],
    },
    config: { workerConcurrencyCap: 2 },
  });

  assert.equal(output.footprint.dispatches, 1);
  assert.equal(output.capacity.used, 0);
  assert.equal(output.footprint.prs, 1);
});

test("tick-plan reports delivered when a successful Linear query is empty", () => {
  const output = runCompactPlan({
    snapshot: { repo: "zaks-io/example", linear: { issues: [] } },
  });

  assert.equal(output.wake.state, "delivered");
});

test("tick-plan does not fail when no Linear queue was queried", () => {
  const output = runPlan({
    snapshot: {
      repo: "zaks-io/example",
      prs: [],
      linear: { skipped: "no --linear-team or Linear credential; use tracker tooling" },
    },
  });
  assert.equal(output.counts.startableTickets, 0);
});

function reviewedPrInput(evidence, reviewRequest, config = { mergeAuthority: "agent" }) {
  return {
    snapshot: {
      repo: "zaks-io/mainstay",
      prs: [
        {
          number: 7,
          state: "open",
          labels: ["risk-low"],
          headSha: "h1",
          reviewDiffFingerprint: "fp1",
          isDraft: false,
          changedFiles: 2,
          checks: { state: "SUCCESS", failed: [], pending: [] },
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
        },
      ],
    },
    config,
    state: {
      reviewEvidenceByPr: { 7: { independentReviewCount: 1, ...evidence } },
      ...(reviewRequest ? { reviewRequestsByPr: { 7: reviewRequest } } : {}),
    },
  };
}

test("tick-plan routes current review findings to the worker instead of re-reviewing", () => {
  const completed = { reviewDiffFingerprint: "fp1", status: "completed" };
  const cases = [
    { reviewVerdict: "NEEDS REVISION", blockingFindings: true },
    { hasReviewEvidence: true, reviewVerdict: "NEEDS REVISION" },
    { reviewVerdict: "DO NOT MERGE" },
  ];
  for (const evidence of cases) {
    const output = runCompactPlan(
      reviewedPrInput(
        { reviewedHeadSha: "h1", reviewedDiffFingerprint: "fp1", ...evidence },
        completed,
      ),
    );
    const kinds = output.actions.map((action) => action.kind);
    assert.ok(kinds.includes("route-fix"), JSON.stringify(output.actions));
    assert.ok(!kinds.includes("request-review"));
    assert.ok(!kinds.includes("verify-conformance"));
  }
});

test("tick-plan re-reviews once the worker pushes past stale findings", () => {
  const output = runCompactPlan(
    reviewedPrInput(
      { reviewedDiffFingerprint: "fp0", reviewVerdict: "NEEDS REVISION", blockingFindings: true },
      { reviewDiffFingerprint: "fp0", status: "completed" },
    ),
  );
  assert.ok(output.actions.some((action) => action.kind === "request-review"));
  assert.ok(!output.actions.some((action) => action.kind === "route-fix"));
});

test("tick-plan never arms auto-merge without configured merge authority", () => {
  const clean = {
    hasReviewEvidence: true,
    reviewedDiffFingerprint: "fp1",
    reviewVerdict: "Ready to Merge",
  };
  for (const config of [{}, { mergeAuthority: "" }]) {
    const output = runCompactPlan(reviewedPrInput(clean, null, config));
    const kinds = output.actions.map((action) => action.kind);
    assert.ok(!kinds.includes("arm-auto-merge"), JSON.stringify(output.actions));
    const human = output.actions.find((action) => action.kind === "route-human-merge");
    assert.equal(human?.reason, "MERGE_AUTHORITY_MISSING");
  }
});

function reviewLifecycleInput(pr = {}, config = {}, state = {}) {
  return {
    snapshot: {
      v: 3,
      repo: "example/repo",
      prs: [
        {
          number: 7,
          state: "open",
          labels: ["risk-low"],
          headSha: "base-merged-head",
          changedFiles: 1,
          reviewDiffFingerprint: "patch-id:current",
          checks: { state: "SUCCESS", failed: [], pending: [] },
          ...pr,
        },
      ],
    },
    config: { mergeAuthority: "agent", ...config },
    state,
  };
}
const humanApproval = (overrides = {}) => ({
  authorType: "User",
  state: "APPROVED",
  headSha: "reviewed-head",
  reviewDiffFingerprint: "patch-id:current",
  ...overrides,
});

test("a human approval survives a base merge when its fingerprint still covers the diff", () => {
  const output = runCompactPlan(
    reviewLifecycleInput({ latestReviews: { human: humanApproval() } }),
  );
  assert.deepEqual(
    output.actions.map((action) => action.kind),
    ["arm-auto-merge"],
  );
  assert.equal(
    output.actions.some((action) => action.kind === "request-review"),
    false,
  );
});

for (const [name, authorType, login] of [
  ["bot approval", "Bot", "some-bot"],
  ["unknown authorship", undefined, "reviewer"],
  ["configured hosted login marked User", "User", "CodeRabbitAI[bot]"],
]) {
  test(`${name} never supplies independent review evidence`, () => {
    const output = runCompactPlan(
      reviewLifecycleInput(
        {
          latestReviews: { [login]: humanApproval({ authorType }) },
        },
        { hostedReviewProvider: "CodeRabbit" },
      ),
    );
    assert.deepEqual(
      output.actions.map((action) => action.kind),
      ["request-review"],
    );
  });
}

test("a fingerprint mismatch prevents approval reuse even when the commit matches", () => {
  const output = runCompactPlan(
    reviewLifecycleInput({
      latestReviews: {
        human: humanApproval({
          headSha: "base-merged-head",
          reviewDiffFingerprint: "patch-id:old",
        }),
      },
    }),
  );
  assert.equal(output.actions[0].kind, "request-review");
});

test("an approval without a fingerprint falls back only to the current head", () => {
  for (const [headSha, expected] of [
    ["base-merged-head", "arm-auto-merge"],
    ["older", "request-review"],
  ]) {
    const output = runCompactPlan(
      reviewLifecycleInput({
        latestReviews: {
          human: humanApproval({ headSha, reviewDiffFingerprint: undefined }),
        },
      }),
    );
    assert.equal(output.actions[0].kind, expected);
  }
});

const hostedLifecycleInput = (review = {}, config = {}, state = {}) =>
  reviewLifecycleInput(
    {
      labels: ["risk-security-sensitive"],
      latestReviews: {
        human: humanApproval(),
        "CodeRabbitAI[bot]": {
          authorType: "Bot",
          state: "COMMENTED",
          headSha: "old-bot-head",
          reviewDiffFingerprint: "patch-id:current",
          ...review,
        },
      },
    },
    { hostedReviewProvider: "CodeRabbit", hostedReviewRiskTiers: "high", ...config },
    state,
  );

test("a CodeRabbit COMMENTED review of the diff completes required hosted review at high risk", () => {
  const output = runPlan(hostedLifecycleInput());
  assert.equal(
    output.actions.some((action) => action.kind === "route-human-merge"),
    true,
  );
  assert.equal(
    output.actions.some((action) => action.kind === "request-hosted-review"),
    false,
  );
  assert.equal(output.waits.length, 0);
  assert.equal(output.decisions.humanMergeLabels[0].action, "APPLY_HUMAN_MERGE_PR_LABEL");
});

test("a hosted review never adds independent review depth", () => {
  const kinds = (config) =>
    runCompactPlan(hostedLifecycleInput({}, config)).actions.map((action) => action.kind);
  assert.equal(kinds({ requiredIndependentReviews: 1 }).includes("route-human-merge"), true);
  assert.equal(kinds({ requiredIndependentReviews: 2 })[0], "request-review");
});

test("a hosted review alone is not independent review evidence", () => {
  const input = hostedLifecycleInput();
  delete input.snapshot.prs[0].latestReviews.human;
  const kinds = runCompactPlan(input).actions.map((action) => action.kind);
  assert.equal(kinds[0], "request-review");
  assert.equal(kinds.includes("route-human-merge"), false);
});

for (const state of ["DISMISSED", "PENDING"]) {
  test(`a sole ${state} hosted review never counts as review evidence`, () => {
    const input = hostedLifecycleInput({ state }, { hostedReviewRiskTiers: [] });
    delete input.snapshot.prs[0].latestReviews.human;
    input.snapshot.prs[0].labels = [];
    assert.equal(runCompactPlan(input).actions[0].kind, "request-review");
  });
}

test("truncated review threads block the human-merge label as well as merge", () => {
  const output = runPlan(
    reviewLifecycleInput(
      { reviewThreadsTruncated: true, latestReviews: { human: humanApproval() } },
      { mergeAuthority: "human" },
    ),
  );
  assert.equal(output.holds[0].reason, "EVIDENCE_TRUNCATED");
  assert.notEqual(output.decisions.humanMergeLabels[0].action, "APPLY_HUMAN_MERGE_PR_LABEL");
});

test("without fingerprints, recorded evidence counts only for its exact head", () => {
  for (const [reviewedHeadSha, expected] of [
    ["older-head", "request-review"],
    ["base-merged-head", "arm-auto-merge"],
  ]) {
    const output = runCompactPlan(
      reviewLifecycleInput(
        { reviewDiffFingerprint: undefined },
        {},
        {
          reviewEvidenceByPr: {
            7: {
              reviewVerdict: "APPROVE",
              independentReviewCount: 1,
              reviewEvidenceCurrent: true,
              reviewedHeadSha,
            },
          },
        },
      ),
    );
    assert.equal(output.actions[0].kind, expected);
  }
});

test("a fingerprint format change falls back to the reviewed head instead of re-reviewing", () => {
  for (const [reviewedHeadSha, expected] of [
    ["base-merged-head", "arm-auto-merge"],
    ["older-head", "request-review"],
  ]) {
    const output = runCompactPlan(
      reviewLifecycleInput(
        {},
        {},
        {
          reviewEvidenceByPr: {
            7: {
              reviewVerdict: "APPROVE",
              independentReviewCount: 1,
              reviewedHeadSha,
              reviewedDiffFingerprint: "sha256:recorded-during-api-outage",
            },
          },
        },
      ),
    );
    assert.equal(output.actions[0].kind, expected);
  }
});

test("known scope drift on a reviewed draft routes a fix before mark-ready", () => {
  const output = runCompactPlan(
    reviewLifecycleInput({
      isDraft: true,
      scopeMatches: false,
      latestReviews: { human: humanApproval() },
    }),
  );
  assert.deepEqual(
    output.actions.map((action) => action.kind),
    ["route-fix"],
  );
});

const priorLocalReview = (reviewVerdict) => ({
  reviewEvidenceByPr: {
    7: {
      reviewVerdict,
      independentReviewCount: 1,
      reviewedHeadSha: "locally-reviewed-head",
      reviewedDiffFingerprint: "patch-id:before-hosted-fix",
    },
  },
});

test("a new diff needs a cross-family delta review even after hosted review", () => {
  const input = hostedLifecycleInput(
    { reviewDiffFingerprint: "patch-id:before-hosted-fix" },
    {},
    priorLocalReview("APPROVE"),
  );
  delete input.snapshot.prs[0].latestReviews.human;
  const [delta] = runCompactPlan(input).actions;
  assert.equal(delta.kind, "request-review");
  assert.equal(delta.deltaFrom, "locally-reviewed-head");

  input.state.reviewEvidenceByPr[7].reviewerFamily = "openai";
  const sameFamily = runCompactPlan(input).actions[0];
  assert.equal(sameFamily.kind, "request-review");
  assert.equal(sameFamily.deltaFrom, undefined);
});

test("fixes for cross-family findings get a cross-family delta review despite hosted review", () => {
  const input = hostedLifecycleInput({}, {}, priorLocalReview("NEEDS REVISION"));
  delete input.snapshot.prs[0].latestReviews.human;
  const [action] = runCompactPlan(input).actions;
  assert.equal(action.kind, "request-review");
  assert.equal(action.deltaFrom, "locally-reviewed-head");
});

for (const [name, review, config] of [
  ["changes requested", { state: "CHANGES_REQUESTED" }, {}],
  ["explicit empty bot list", {}, { hostedReviewBots: [] }],
  ["dismissed", { state: "DISMISSED" }, {}],
  ["pending", { state: "PENDING" }, {}],
]) {
  test(`hosted ${name} leaves the required review incomplete`, () => {
    const output = runCompactPlan(hostedLifecycleInput(review, config));
    assert.equal(output.actions[0].kind, "resolve-hosted-review-mode");
  });
}

test("hosted bot logins normalize case and suffixes, and a live hosted review beats saved state", () => {
  const input = hostedLifecycleInput(
    {},
    {
      hostedReviewProvider: "Other provider",
      hostedReviewBots: ["CODERABBITAI"],
      hostedReviewRiskTiers: ["high"],
    },
  );
  assert.equal(
    runCompactPlan(input).actions.some((action) => action.kind === "route-human-merge"),
    true,
  );
  for (const saved of [
    { hostedReviewComplete: false },
    {
      hostedReviewPending: true,
      hostedReviewComplete: false,
      hostedReviewDiffFingerprint: "patch-id:current",
    },
    { skipped: true, hostedReviewComplete: false },
  ]) {
    input.state.hostedReviewByPr = { 7: saved };
    const kinds = runCompactPlan(input).actions.map((action) => action.kind);
    assert.equal(kinds.includes("route-human-merge"), true, JSON.stringify(saved));
  }
  input.snapshot.prs[0].latestReviews["CodeRabbitAI[bot]"].state = "DISMISSED";
  input.state.hostedReviewByPr = { 7: { hostedReviewComplete: false } };
  assert.equal(runCompactPlan(input).actions[0].kind, "request-hosted-review");
});

test("a hosted review of an earlier diff completes the once-per-PR hosted gate", () => {
  for (const review of [
    { reviewDiffFingerprint: "patch-id:stale" },
    { reviewDiffFingerprint: undefined },
  ]) {
    const kinds = runCompactPlan(hostedLifecycleInput(review)).actions.map((a) => a.kind);
    assert.equal(kinds.includes("route-human-merge"), true, JSON.stringify(review));
  }
});

test("tier policy requires hosted review even when explicit required is false", () => {
  const output = runCompactPlan(
    hostedLifecycleInput(
      { state: "DISMISSED" },
      {},
      {
        hostedReviewByPr: { 7: { required: false } },
      },
    ),
  );
  assert.equal(output.actions[0].kind, "resolve-hosted-review-mode");
});

test("omitted tier policy requires hosted review at normal and high risk; an empty list disables it", () => {
  const kinds = (config, labels) => {
    const input = hostedLifecycleInput({ state: "DISMISSED" }, config);
    if (labels) input.snapshot.prs[0].labels = labels;
    return runCompactPlan(input).actions.map((action) => action.kind);
  };
  assert.equal(kinds({ hostedReviewRiskTiers: undefined })[0], "resolve-hosted-review-mode");
  assert.equal(
    kinds({ hostedReviewRiskTiers: undefined }, ["risk-normal"])[0],
    "resolve-hosted-review-mode",
  );
  assert.deepEqual(kinds({ hostedReviewRiskTiers: undefined }, ["risk-low"]), ["arm-auto-merge"]);
  assert.equal(kinds({ hostedReviewRiskTiers: [] }).includes("route-human-merge"), true);
});

test("a draft gets cross-family review, then hosted review, then becomes ready without merging", () => {
  const input = reviewLifecycleInput(
    { isDraft: true, labels: ["risk-normal"] },
    { hostedReviewProvider: "CodeRabbit" },
  );
  const requested = runCompactPlan(input);
  assert.equal(requested.actions[0].kind, "request-review");
  input.state.reviewRequestsByPr = {
    7: {
      headSha: "old-request-head",
      reviewDiffFingerprint: "patch-id:current",
      status: "running",
    },
  };
  assert.equal(runCompactPlan(input).waits[0].reason, "REVIEW_IN_FLIGHT");
  input.snapshot.prs[0].latestReviews = { human: humanApproval() };
  assert.equal(runCompactPlan(input).actions[0].kind, "resolve-hosted-review-mode");
  input.state.hostedReviewByPr = { 7: { autoReviewMode: "disabled" } };
  assert.equal(runCompactPlan(input).actions[0].kind, "request-hosted-review");
  input.snapshot.prs[0].latestReviews["coderabbitai[bot]"] = {
    authorType: "Bot",
    state: "COMMENTED",
    headSha: "base-merged-head",
    reviewDiffFingerprint: "patch-id:current",
  };
  const ready = runPlan(input);
  assert.deepEqual(ready.actions, [
    { target: "pr:7", kind: "mark-ready", owner: "orchestrator", reason: "REVIEW_CLEAN" },
  ]);
  assert.equal(ready.decisions.humanMergeLabels[0].action, "LEAVE_UNCHANGED");
  input.snapshot.prs[0].isDraft = false;
  assert.deepEqual(
    runCompactPlan(input).actions.map((action) => action.kind),
    ["arm-auto-merge"],
  );
});

for (const [change, kind] of [
  [{ reviewThreadsTruncated: true }, null],
  [{ changedFiles: 0 }, "reconcile-empty-pr"],
  [{ reviewDecision: "CHANGES_REQUESTED" }, "route-review-fix"],
  [{ unresolvedThreads: 1 }, "route-review-fix"],
  [{ mergeable: "CONFLICTING" }, "route-conflict-fix"],
  [{ mergeStateStatus: "BEHIND" }, "update-branch"],
  [{ checks: { state: "FAILURE", failed: ["unit"] } }, "route-check-fix"],
  [{ checks: { state: "PENDING", pending: ["unit"] } }, null],
  [{ checks: { state: "NONE" } }, "verify-checks"],
]) {
  test(`draft lifecycle handles ${JSON.stringify(change)} before review`, () => {
    const output = runCompactPlan(reviewLifecycleInput({ isDraft: true, ...change }));
    assert.equal(output.actions[0]?.kind ?? null, kind);
    assert.equal(
      output.actions.some((action) => action.kind === "mark-ready"),
      false,
    );
  });
}

for (const reviewVerdict of ["Ready to Merge", "NEEDS REVISION"]) {
  test(`changed diff requests a delta after ${reviewVerdict}`, () => {
    const input = reviewLifecycleInput(
      { isDraft: true },
      {},
      {
        reviewEvidenceByPr: {
          7: {
            reviewEvidenceCurrent: false,
            reviewedHeadSha: "prior-reviewed-head",
            reviewedDiffFingerprint: "patch-id:prior",
            independentReviewCount: 1,
            reviewVerdict,
          },
        },
        reviewRequestsByPr: {
          7: {
            headSha: "base-merged-head",
            reviewDiffFingerprint: "patch-id:prior",
            status: "running",
          },
        },
      },
    );
    const output = runCompactPlan(input);
    assert.deepEqual(output.actions[0], {
      target: "pr:7",
      kind: "request-review",
      owner: "review-worker",
      reason: "REVIEW_REQUIRED",
      reviewDiffFingerprint: "patch-id:current",
      deltaFrom: "prior-reviewed-head",
      idempotencyKey: "review:7:patch-id:current",
    });
  });
}

test("a running review request covers the PR by same-format fingerprint, else by exact head", () => {
  const input = reviewLifecycleInput();
  const outcome = (request) => {
    input.state = { reviewRequestsByPr: { 7: { status: "running", ...request } } };
    const output = runCompactPlan(input);
    return output.waits[0]?.reason ?? output.actions[0].kind;
  };
  assert.equal(outcome({ headSha: "base-merged-head" }), "REVIEW_IN_FLIGHT");
  assert.equal(
    outcome({ headSha: "base-merged-head", reviewDiffFingerprint: "sha256:same-head" }),
    "REVIEW_IN_FLIGHT",
  );
  assert.equal(
    outcome({ headSha: "older-head", reviewDiffFingerprint: "sha256:older" }),
    "request-review",
  );
  assert.equal(
    outcome({ headSha: "older-head", reviewDiffFingerprint: "patch-id:current" }),
    "REVIEW_IN_FLIGHT",
  );
  assert.equal(
    outcome({ headSha: "base-merged-head", reviewDiffFingerprint: "patch-id:other" }),
    "request-review",
  );
  delete input.snapshot.prs[0].reviewDiffFingerprint;
  assert.equal(outcome({ headSha: "base-merged-head" }), "REVIEW_IN_FLIGHT");
  input.state = {};
  assert.equal(runCompactPlan(input).actions[0].idempotencyKey, "review:7:base-merged-head");
});

test("a hosted review without a fingerprint completes the hosted gate", () => {
  const output = runCompactPlan(
    hostedLifecycleInput({ headSha: "base-merged-head", reviewDiffFingerprint: undefined }),
  );
  assert.ok(output.actions.some((action) => action.kind === "route-human-merge"));
});

test("a fingerprint saved with old evidence cannot stand in for the live diff", () => {
  const output = runPlan(
    reviewLifecycleInput(
      {},
      { hostedReviewRiskTiers: [] },
      {
        reviewEvidenceByPr: { 7: { currentReviewDiffFingerprint: "patch-id:old" } },
        hostedReviewByPr: {
          7: { hostedReviewComplete: true, hostedReviewDiffFingerprint: "patch-id:old" },
        },
      },
    ),
  );
  assert.equal(output.actions[0].kind, "request-review");
  assert.equal(output.decisions.humanMergeLabels[0].action, "LEAVE_UNCHANGED");
});

test("checks and threads saved with evidence cannot override the live PR for the label", () => {
  const output = runPlan(
    reviewLifecycleInput(
      {
        checks: { state: "FAILURE", failed: ["unit"], pending: [] },
        unresolvedThreads: 1,
        latestReviews: { human: humanApproval() },
      },
      { mergeAuthority: "human", hostedReviewRiskTiers: [] },
      { reviewEvidenceByPr: { 7: { requiredChecksPassed: true, unresolvedThreads: 0 } } },
    ),
  );
  assert.notEqual(output.decisions.humanMergeLabels[0].action, "APPLY_HUMAN_MERGE_PR_LABEL");
});

test("a saved label-presence flag cannot hide a live human-merge label on a changed diff", () => {
  const output = runPlan(
    reviewLifecycleInput(
      { labels: ["needs-human-merge"] },
      { mergeAuthority: "human", hostedReviewRiskTiers: [] },
      {
        reviewEvidenceByPr: {
          7: {
            reviewedDiffFingerprint: "patch-id:old",
            reviewVerdict: "Ready to Merge",
            independentReviewCount: 1,
            humanMergePrLabelApplied: false,
          },
        },
      },
    ),
  );
  assert.ok(output.actions.some((action) => action.kind === "request-review"));
  assert.equal(output.decisions.humanMergeLabels[0].action, "CLEAR_HUMAN_MERGE_PR_LABEL");
});

test("findings on the exact current head route to a fix when no fingerprint exists", () => {
  const input = reviewLifecycleInput(
    {},
    {},
    {
      reviewEvidenceByPr: {
        7: { reviewedHeadSha: "base-merged-head", reviewVerdict: "NEEDS REVISION" },
      },
    },
  );
  delete input.snapshot.prs[0].reviewDiffFingerprint;
  assert.equal(runCompactPlan(input).actions[0].kind, "route-fix");
});

test("a risk tier recorded with review evidence also requires hosted review", () => {
  const output = runCompactPlan(
    reviewLifecycleInput(
      { latestReviews: { human: humanApproval() } },
      {},
      { reviewEvidenceByPr: { 7: { riskTier: "high" } } },
    ),
  );
  assert.equal(output.actions[0].kind, "resolve-hosted-review-mode");
});

test("a recorded hosted completion counts once per PR at any head or fingerprint format", () => {
  const kinds = (hostedReviewHeadSha) =>
    runCompactPlan(
      reviewLifecycleInput(
        { labels: ["risk-security-sensitive"], latestReviews: { human: humanApproval() } },
        { hostedReviewRiskTiers: ["high"] },
        {
          hostedReviewByPr: {
            7: {
              hostedReviewComplete: true,
              hostedReviewDiffFingerprint: "sha256:same-head",
              hostedReviewHeadSha,
            },
          },
        },
      ),
    ).actions.map((action) => action.kind);
  assert.equal(kinds("base-merged-head").includes("route-human-merge"), true);
  assert.equal(kinds("older-head").includes("route-human-merge"), true);
});

test("current findings on a draft route to fixes before readiness", () => {
  const output = runCompactPlan(
    reviewLifecycleInput(
      { isDraft: true },
      {},
      {
        reviewEvidenceByPr: {
          7: {
            reviewedDiffFingerprint: "patch-id:current",
            reviewVerdict: "NEEDS REVISION",
            blockingFindings: true,
          },
        },
      },
    ),
  );
  assert.deepEqual(
    output.actions.map((action) => action.kind),
    ["route-fix"],
  );
});

test("a prior GitHub approval supplies the head for a delta review", () => {
  const output = runCompactPlan(
    reviewLifecycleInput({
      latestReviews: {
        human: humanApproval({
          headSha: "last-reviewed-head",
          reviewDiffFingerprint: "patch-id:previous",
        }),
      },
    }),
  );
  assert.equal(output.actions[0].deltaFrom, "last-reviewed-head");
  assert.equal(output.actions[0].reviewDiffFingerprint, "patch-id:current");
});

test("an unassessed merge-ready PR holds for Triage instead of merging", () => {
  const input = reviewLifecycleInput({ labels: [], latestReviews: { human: humanApproval() } });
  const output = runCompactPlan(input);
  assert.deepEqual(output.actions, []);
  assert.deepEqual(output.holds, [
    { target: "pr:7", owner: "ziw-triage", reason: "RISK_UNASSESSED" },
  ]);
});

test("normal risk merges by agent authority once cross-family and hosted reviews are clean", () => {
  const input = hostedLifecycleInput(
    { headSha: "base-merged-head" },
    { hostedReviewRiskTiers: undefined },
    { hostedReviewByPr: { 7: { autoReviewMode: "disabled" } } },
  );
  input.snapshot.prs[0].labels = ["risk-normal"];
  assert.deepEqual(
    runCompactPlan(input).actions.map((action) => action.kind),
    ["arm-auto-merge"],
  );
  delete input.snapshot.prs[0].latestReviews["CodeRabbitAI[bot]"];
  assert.equal(runCompactPlan(input).actions[0].kind, "request-hosted-review");
  input.state.hostedReviewByPr[7] = {
    autoReviewMode: "disabled",
    hostedReviewPending: true,
    hostedReviewComplete: false,
    hostedReviewDiffFingerprint: "patch-id:current",
  };
  assert.equal(runCompactPlan(input).waits[0].reason, "HOSTED_REVIEW_PENDING");
  input.snapshot.prs[0].latestReviews["coderabbitai[bot]"] = {
    authorType: "Bot",
    state: "COMMENTED",
    headSha: "base-merged-head",
    reviewDiffFingerprint: "patch-id:current",
  };
  assert.deepEqual(
    runCompactPlan(input).actions.map((action) => action.kind),
    ["arm-auto-merge"],
  );
});

test("a stale hosted changes request asks the hosted reviewer to review again", () => {
  const input = hostedLifecycleInput(
    { state: "CHANGES_REQUESTED", reviewDiffFingerprint: "patch-id:before-fix" },
    {},
    { hostedReviewByPr: { 7: { autoReviewMode: "disabled" } } },
  );
  input.snapshot.prs[0].reviewDecision = "CHANGES_REQUESTED";
  assert.equal(runCompactPlan(input).actions[0].kind, "request-hosted-review");

  input.snapshot.prs[0].unresolvedThreads = 1;
  assert.equal(runCompactPlan(input).actions[0].kind, "route-review-fix");
  input.snapshot.prs[0].unresolvedThreads = 0;

  input.snapshot.prs[0].latestReviews["CodeRabbitAI[bot]"].reviewDiffFingerprint =
    "patch-id:current";
  assert.equal(runCompactPlan(input).actions[0].kind, "route-review-fix");

  input.snapshot.prs[0].latestReviews["CodeRabbitAI[bot]"].reviewDiffFingerprint =
    "patch-id:before-fix";
  input.snapshot.prs[0].latestReviews.human = humanApproval({ state: "CHANGES_REQUESTED" });
  assert.equal(runCompactPlan(input).actions[0].kind, "route-review-fix");
});

test("a ticket without a risk label goes to Triage before dispatch", () => {
  const output = runCompactPlan({
    snapshot: {
      repo: "example/repo",
      prs: [],
      linear: {
        issues: [
          {
            identifier: "EXA-1",
            state: "Todo",
            stateType: "unstarted",
            labels: ["kind-slice", "ready-for-agent", "example/repo"],
            footprint: ["src/a.ts"],
          },
        ],
      },
    },
    config: { mergeAuthority: "agent", linearRouteLabel: "example/repo" },
  });
  const [action] = output.actions;
  assert.equal(action.kind, "prepare-ticket");
  assert.deepEqual(action.startableBlockers, ["missing risk label"]);
});

test("live PR labels outrank labels saved with review evidence", () => {
  const input = hostedLifecycleInput(
    {},
    {},
    { reviewEvidenceByPr: { 7: { labels: ["risk-low"], prLabels: ["risk-low"] } } },
  );
  const kinds = runCompactPlan(input).actions.map((action) => action.kind);
  assert.equal(kinds.includes("route-human-merge"), true);
  assert.equal(kinds.includes("arm-auto-merge"), false);
});

test("production keeps high risk for human merge even when config lists it for auto-merge", () => {
  const kinds = runCompactPlan(
    hostedLifecycleInput({}, { autoMergeRiskTiers: ["low", "medium", "high"] }),
  ).actions.map((action) => action.kind);
  assert.equal(kinds.includes("route-human-merge"), true);
  assert.equal(kinds.includes("arm-auto-merge"), false);
});

test("a reviewed draft holds for Triage without risk and for a human after a hosted skip", () => {
  const input = reviewLifecycleInput(
    { isDraft: true, labels: [], latestReviews: { human: humanApproval() } },
    { hostedReviewProvider: "CodeRabbit" },
  );
  const unassessed = runCompactPlan(input);
  assert.deepEqual(unassessed.actions, []);
  assert.equal(unassessed.holds[0].reason, "RISK_UNASSESSED");

  input.snapshot.prs[0].labels = ["risk-normal"];
  input.state.hostedReviewByPr = { 7: { skipped: true } };
  const skipped = runCompactPlan(input);
  assert.deepEqual(skipped.actions, []);
  assert.equal(skipped.holds[0].reason, "HOSTED_REVIEW_SKIPPED");
});

test("enabled auto-review does not wait on a draft; the hosted review is requested", () => {
  const input = reviewLifecycleInput(
    { isDraft: true, labels: ["risk-normal"], latestReviews: { human: humanApproval() } },
    { hostedReviewProvider: "CodeRabbit" },
    { hostedReviewByPr: { 7: { autoReviewMode: "enabled" } } },
  );
  assert.equal(runCompactPlan(input).actions[0].kind, "request-hosted-review");
});

test("a stale hosted changes request goes to a human once the CLI fallback ran or was skipped", () => {
  const input = hostedLifecycleInput(
    { state: "CHANGES_REQUESTED", reviewDiffFingerprint: "patch-id:before-fix" },
    {},
  );
  input.snapshot.prs[0].reviewDecision = "CHANGES_REQUESTED";
  for (const saved of [
    {
      hostedReviewComplete: true,
      hostedReviewDiffFingerprint: "patch-id:current",
      hostedReviewHeadSha: "base-merged-head",
    },
    { skipped: true },
  ]) {
    input.state.hostedReviewByPr = { 7: saved };
    const output = runCompactPlan(input);
    assert.deepEqual(output.actions, [], JSON.stringify(saved));
    assert.equal(output.holds[0].reason, "HOSTED_CHANGES_REQUEST_STALE");
  }
});

test("a saved startable ticket without live facts needs a risk label to dispatch", () => {
  const input = (labels) => ({
    snapshot: { repo: "example/repo", prs: [], linear: { issues: [] } },
    config: { mergeAuthority: "agent" },
    state: { startableTickets: [{ id: "EXA-1", labels, footprint: ["src/a.ts"] }] },
  });
  const unassessed = runCompactPlan(input([]));
  assert.equal(
    unassessed.actions.some((action) => action.kind === "dispatch"),
    false,
  );
  assert.deepEqual(unassessed.holds, [
    { target: "ticket:EXA-1", reason: "RISK_UNASSESSED", owner: "ziw-triage" },
  ]);
  assert.equal(
    runCompactPlan(input(["risk-low"])).actions.some((action) => action.kind === "dispatch"),
    true,
  );
});

test("a same-family review of the current diff holds for a human instead of repeating", () => {
  const input = reviewLifecycleInput(
    { labels: ["risk-normal"] },
    {},
    {
      reviewEvidenceByPr: {
        7: {
          reviewVerdict: "APPROVE",
          independentReviewCount: 1,
          reviewedHeadSha: "base-merged-head",
          reviewedDiffFingerprint: "patch-id:current",
          authorFamily: "anthropic",
          reviewerFamily: "Anthropic",
        },
      },
    },
  );
  const held = runCompactPlan(input);
  assert.deepEqual(held.actions, []);
  assert.deepEqual(held.holds, [
    { target: "pr:7", owner: "human", reason: "REVIEW_NOT_CROSS_FAMILY" },
  ]);

  input.snapshot.prs[0].reviewDiffFingerprint = "patch-id:next";
  input.snapshot.prs[0].headSha = "next-head";
  const [next] = runCompactPlan(input).actions;
  assert.equal(next.kind, "request-review");
  assert.equal(next.deltaFrom, undefined);
});
