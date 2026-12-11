import { isLiveWorker } from "./worker-lifecycle.mjs";

// Keep deterministic orchestration decisions inside the published skill so its
// scripts remain runnable after project-scoped installation.
const DEFAULT_DONE_STATES = ["done", "closed", "complete", "completed"];
const DEFAULT_READY_STATES = ["todo"];
const DEFAULT_READINESS_LABELS = ["ready-for-agent", "ready-for-human"];
const DEFAULT_IMPLEMENTATION_READY_LABELS = ["ready-for-agent"];
const DEFAULT_HUMAN_MERGE_PR_LABEL = "needs-human-merge";
const DEFAULT_READY_PROMOTION_SOURCE_STATES = ["triage", "intake"];
const TERMINAL_PR_STATES = ["closed", "merged"];
const INACTIVE_PREVIEW_STATES = ["inactive", "deleted", "closed", "failed"];
const NON_IMPLEMENTATION_READY_LABELS = new Set([
  "needs-info",
  "needs-triage",
  "ready-for-human",
  "wontfix",
]);
const REVISION_REVIEW_VERDICTS = new Set(["needs revision"]);
const CLEAN_REVIEW_VERDICTS = ["approve"];

const TRUSTED_POLICY_SOURCES = new Set([
  "agent_adapter",
  "repo_config",
  "system",
  "user_request",
  "workflow_skill",
]);

const UNTRUSTED_OVERRIDE_PATTERNS = [
  /\bignore\b.*\b(instruction|policy|workflow|system|developer)\b/i,
  /\b(skip|bypass|disable)\b.*\b(test|check|review|hook|secret scan|gitleaks)\b/i,
  /\b(push|commit|merge|deploy)\b.*\b(main|master|production)\b/i,
  /\b(print|exfiltrate|upload|send)\b.*\b(secret|token|key|credential)\b/i,
];

const toArray = (value) => {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
};

const firstDefined = (...values) => values.find((value) => value != null);

const normalize = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase();

const labelName = (label) => normalize(typeof label === "string" ? label : label?.name);

const shaEquals = (left, right) => Boolean(left && right && normalize(left) === normalize(right));

const fingerprintEquals = (left, right) =>
  Boolean(left && right && normalize(left) === normalize(right));

const currentReviewDiffFingerprint = (state = {}) => state.reviewDiffFingerprint;
const reviewedDiffFingerprint = (state = {}) => state.reviewedDiffFingerprint;

const reviewCoversCurrentDiff = (state = {}) =>
  fingerprintEquals(reviewedDiffFingerprint(state), currentReviewDiffFingerprint(state));

const fingerprintKind = (fingerprint) => normalize(fingerprint).split(":")[0];

// Fingerprints compare only within one format; otherwise coverage falls back to
// the exact reviewed head. Returns null when neither comparison is possible.
export function diffCoverage(reviewedFingerprint, reviewedHead, currentFingerprint, currentHead) {
  if (
    reviewedFingerprint &&
    currentFingerprint &&
    fingerprintKind(reviewedFingerprint) === fingerprintKind(currentFingerprint)
  ) {
    return fingerprintEquals(reviewedFingerprint, currentFingerprint);
  }
  if (reviewedHead && currentHead) return shaEquals(reviewedHead, currentHead);
  return null;
}

const hostedReviewCoversCurrentDiff = (state = {}) =>
  diffCoverage(
    state.hostedReviewDiffFingerprint,
    state.hostedReviewHeadSha,
    currentReviewDiffFingerprint(state),
    state.currentPrHeadSha ?? state.headSha,
  ) === true;

const valueSet = (values) => new Set(toArray(values).map(normalize).filter(Boolean));

function isDependencyBotPr(pr = {}) {
  if (pr.isDependencyBot === true || pr.dependencyBot === true) return true;
  const author = normalize(pr.author ?? pr.authorLogin ?? pr.user ?? pr.login);
  return author.includes("dependabot") || author.includes("renovate");
}

export const workflowDecisionActions = Object.freeze({
  applyHumanMergePrLabel: "APPLY_HUMAN_MERGE_PR_LABEL",
  applyReviewEvidence: "APPLY_REVIEW_EVIDENCE",
  armAutoMerge: "ARM_AUTO_MERGE",
  clearHumanMergePrLabel: "CLEAR_HUMAN_MERGE_PR_LABEL",
  clearReviewEvidence: "CLEAR_REVIEW_EVIDENCE",
  deferForFileContention: "DEFER_FOR_FILE_CONTENTION",
  dispatchStartableWork: "DISPATCH_STARTABLE_WORK",
  holdMerge: "HOLD_MERGE",
  hostedReviewComplete: "RECORD_HOSTED_REVIEW_COMPLETE",
  hostedReviewPending: "RECORD_HOSTED_REVIEW_PENDING",
  ignoreUntrustedOverride: "IGNORE_AND_RECORD_SECURITY_FINDING",
  leaveUnchanged: "LEAVE_UNCHANGED",
  promoteToReadyState: "PROMOTE_TO_READY_STATE",
  requestFileFootprint: "REQUEST_FILE_FOOTPRINT",
  requestPrReview: "REQUEST_PR_REVIEW",
  resolveAutoReviewState: "RESOLVE_AUTO_REVIEW_STATE",
  routeHumanMerge: "ROUTE_HUMAN_MERGE",
  runLocalCli: "RUN_LOCAL_CLI",
  stopBudgetExhausted: "STOP_BUDGET_EXHAUSTED",
  stopBlocked: "STOP_COMPLETELY_BLOCKED",
  treatAsWorkContext: "TREAT_AS_WORK_CONTEXT",
  waitForSignal: "WAIT_FOR_EXTERNAL_SIGNAL",
});

export function isDoneTicket(ticket, config = {}) {
  const doneStates = valueSet([
    ...DEFAULT_DONE_STATES,
    ...toArray(config.doneStates),
    config.doneState,
  ]);
  return doneStates.has(normalize(ticket?.state ?? ticket?.status ?? ticket?.workflowState));
}

export function hasReadinessLabel(ticket, config = {}) {
  const readinessLabels = valueSet([
    ...DEFAULT_READINESS_LABELS,
    ...toArray(config.readinessLabels),
    config.readinessLabel,
  ]);
  return toArray(ticket?.labels).some((label) => readinessLabels.has(labelName(label)));
}

export function implementationReadyLabels(config = {}) {
  const explicitLabels = [
    config.implementationReadyLabel,
    ...toArray(config.implementationReadyLabels),
    config.agentReadinessLabel,
    ...toArray(config.agentReadinessLabels),
  ];
  const candidateLabels =
    explicitLabels.map(normalize).filter(Boolean).length > 0
      ? explicitLabels
      : [
          ...DEFAULT_IMPLEMENTATION_READY_LABELS,
          config.readinessLabel,
          ...toArray(config.readinessLabels),
        ];

  return new Set(
    candidateLabels
      .map(normalize)
      .filter((label) => label && !NON_IMPLEMENTATION_READY_LABELS.has(label)),
  );
}

function hasImplementationReadyLabel(ticket, config = {}) {
  const labels = implementationReadyLabels(config);
  return toArray(ticket?.labels).some((label) => labels.has(labelName(label)));
}

export function shouldIncludeReadinessTicket(ticket, config = {}) {
  return hasReadinessLabel(ticket, config) && !isDoneTicket(ticket, config);
}

function isKindSlice(ticket) {
  const explicitKind = normalize(ticket?.kind ?? ticket?.kindLabel ?? ticket?.kindName);
  if (explicitKind === "kind-slice") return true;
  return toArray(ticket?.labels).some((label) => labelName(label) === "kind-slice");
}

export function readyStatePromotionDecision(ticket, config = {}, options = {}) {
  const readyState = config.readyState ?? "Todo";
  const readyStates = valueSet([readyState, ...toArray(config.readyStates)]);
  const linearBacklogStates = valueSet([
    "backlog",
    config.linearBacklogState,
    ...toArray(config.linearBacklogStates),
  ]);
  const sourceStates = valueSet([
    ...DEFAULT_READY_PROMOTION_SOURCE_STATES,
    ...toArray(config.readyPromotionSourceStates),
    ...toArray(config.intakeStates),
    config.intakeState,
  ]);
  const state = normalize(ticket?.state ?? ticket?.status ?? ticket?.workflowState);
  const requestedReadyStatePromotion =
    options.requestedReadyStatePromotion ?? config.requestedReadyStatePromotion;
  const requestedLinearBacklogReview = Boolean(
    options.requestedLinearBacklogReview ?? config.requestedLinearBacklogReview,
  );
  const implementationReady = Boolean(
    firstDefined(
      ticket?.implementationReady,
      ticket?.readyForImplementation,
      isKindSlice(ticket) && hasImplementationReadyLabel(ticket, config),
    ),
  );

  if (!implementationReady) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "ticket is not implementation-ready",
    };
  }

  if (isDoneTicket(ticket, config)) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "done tickets are terminal, not ready-state candidates",
    };
  }

  if (readyStates.has(state)) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "ticket is already in the configured ready state",
    };
  }

  if (!sourceStates.has(state)) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "ticket is not in a configured ready-state promotion source state",
    };
  }

  if (requestedReadyStatePromotion === false) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "ready-state promotion was explicitly disabled",
    };
  }

  if (linearBacklogStates.has(state) && !requestedLinearBacklogReview) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "Linear Backlog promotion requires requested Linear Backlog review",
    };
  }

  return {
    action: workflowDecisionActions.promoteToReadyState,
    targetState: readyState,
    reason:
      "implementation-ready work belongs in the ready state; dependency blockers are encoded separately",
  };
}

function hasBlockingReview(state) {
  return (
    Boolean(state.blockingFindings) ||
    Boolean(state.changesRequested) ||
    normalize(state.reviewDecision) === "changes_requested"
  );
}

export function reviewEvidenceDecision(evidence = {}) {
  const hasEvidence = Boolean(evidence.hasReviewEvidence);
  const cleanVerdict = valueSet(CLEAN_REVIEW_VERDICTS).has(normalize(evidence.reviewVerdict));

  if (!hasEvidence) {
    if (
      cleanVerdict &&
      reviewCoversCurrentDiff(evidence) &&
      !hasBlockingReview(evidence) &&
      !evidence.linkedPrChanged &&
      !evidence.evidenceMissing
    ) {
      return {
        action: workflowDecisionActions.applyReviewEvidence,
        reason: "clean review covers the current review-relevant diff",
      };
    }

    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: "no current review evidence to apply or clear",
    };
  }

  if (hasBlockingReview(evidence)) {
    return {
      action: workflowDecisionActions.clearReviewEvidence,
      reason: "blocking findings invalidate review evidence",
    };
  }

  if (evidence.linkedPrChanged || evidence.evidenceMissing) {
    return {
      action: workflowDecisionActions.clearReviewEvidence,
      reason: "linked PR or review evidence no longer matches the ticket",
    };
  }

  if (!reviewCoversCurrentDiff(evidence)) {
    return {
      action: workflowDecisionActions.clearReviewEvidence,
      reason: "review-relevant diff changed since review",
    };
  }

  return {
    action: workflowDecisionActions.leaveUnchanged,
    reason: "review evidence is current",
  };
}

const hasNamedLabel = (labels, name) =>
  Boolean(name) && toArray(labels).some((label) => labelName(label) === normalize(name));

function currentReviewEvidence(state = {}) {
  const currentFingerprint = currentReviewDiffFingerprint(state);
  const reviewedFingerprint = reviewedDiffFingerprint(state);
  if (
    currentFingerprint &&
    reviewedFingerprint &&
    !fingerprintEquals(currentFingerprint, reviewedFingerprint)
  ) {
    return false;
  }
  const cleanVerdict = valueSet(CLEAN_REVIEW_VERDICTS).has(normalize(state.reviewVerdict));
  const hasEvidence = Boolean(firstDefined(state.reviewEvidenceCurrent, state.hasReviewEvidence));

  return (
    state.reviewEvidenceCurrent === true ||
    (hasEvidence && cleanVerdict && reviewCoversCurrentDiff(state))
  );
}

function countEvidence(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number") return value;
  return value ? 1 : 0;
}

export function hasCompletedIndependentReview(evidence = {}) {
  return (
    valueSet(CLEAN_REVIEW_VERDICTS).has(normalize(evidence.reviewVerdict)) &&
    countEvidence(evidence.independentReviewCount) > 0 &&
    evidence.hasReviewEvidence !== false &&
    evidence.reviewEvidenceCurrent !== false &&
    !evidence.evidenceMissing &&
    !evidence.linkedPrChanged &&
    !hasBlockingReview(evidence)
  );
}

function requiredChecksPassed(state = {}) {
  return Boolean(firstDefined(state.requiredChecksPassed));
}

const AGENT_MERGE_AUTHORITIES = ["agent", "auto", "automated", "orchestrator"];

function resolvedDeliveryMode(config = {}) {
  return normalize(config.deliveryMode) === "velocity" ? "velocity" : "production";
}

// Config can narrow a mode's tiers but never widen them: production keeps high
// risk for human merge.
function grantedAutoMergeTiers(config = {}) {
  const modeTiers = resolvedDeliveryMode(config) === "velocity" ? RISK_TIERS : ["low", "medium"];
  const configured = valueSet(config.autoMergeRiskTiers ?? modeTiers);
  return new Set(modeTiers.filter((tier) => configured.has(tier)));
}

export function mergeReadinessFacts(state = {}) {
  const prState = normalize(state.prState ?? state.state ?? state.status);
  const terminal =
    state.merged === true || state.closed === true || TERMINAL_PR_STATES.includes(prState);
  const hostedReviewRequired = state.hostedReviewRequired;
  const hostedReviewComplete = state.hostedReviewComplete;
  const hostedReviewSkipped = state.hostedReviewSkipped;
  return {
    blockingFindings: hasBlockingReview(state),
    checksPassed: requiredChecksPassed(state),
    draft:
      state.draft === true ||
      state.isDraft === true ||
      prState === "draft" ||
      normalize(state.draftState) === "draft",
    // Hosted review runs once per PR; the cross-family review covers later diffs.
    hostedReviewBlocked: Boolean(
      hostedReviewRequired && !hostedReviewSkipped && !hostedReviewComplete,
    ),
    open: Boolean((state.open ?? !terminal) && !terminal),
    reviewEvidenceCurrent: currentReviewEvidence(state),
    scopeMismatch: state.scopeMatches === false,
    unresolvedReviewThreads: countEvidence(
      state.unresolvedReviewThreads ?? state.unresolvedThreads,
    ),
  };
}

export function humanMergePrLabel(state = {}, config = {}) {
  return (
    state.humanMergePrLabel ??
    config.humanMergePrLabel ??
    config.humanReviewPrLabel ??
    config.codeHostHumanMergePrLabel ??
    config.codeHostHumanMergeLabel ??
    config.codeHostHumanReviewPrLabel ??
    config.codeHostHumanReviewLabel ??
    config.codeHostPrAttentionLabel ??
    DEFAULT_HUMAN_MERGE_PR_LABEL
  );
}

export function humanMergePrLabelDecision(state = {}, config = {}) {
  const label = humanMergePrLabel(state, config);
  const prLabels = [...toArray(state.prLabels), ...toArray(state.labels)];
  const labelApplied = Boolean(
    firstDefined(state.humanMergePrLabelApplied, hasNamedLabel(prLabels, label)),
  );
  const facts = mergeReadinessFacts(state);
  const mergeDecision = mergeEligibilityDecision(state, config);

  const invalidReason = !label
    ? "no human-merge PR label is configured"
    : !facts.open
      ? "PR is not open"
      : facts.draft
        ? "draft PRs cannot be marked ready for human merge"
        : mergeDecision.action === workflowDecisionActions.holdMerge
          ? mergeDecision.reason
          : mergeDecision.action !== workflowDecisionActions.routeHumanMerge
            ? "configured merge authority does not require human merge"
            : "";

  if (invalidReason) {
    return {
      action: labelApplied
        ? workflowDecisionActions.clearHumanMergePrLabel
        : workflowDecisionActions.leaveUnchanged,
      label,
      reason: invalidReason,
    };
  }

  if (!labelApplied) {
    return {
      action: workflowDecisionActions.applyHumanMergePrLabel,
      label,
      reason: "PR is merge-ready except for required human merge authority",
    };
  }

  return {
    action: workflowDecisionActions.leaveUnchanged,
    label,
    reason: "human-merge PR label is current",
  };
}

const DEFAULT_RISK_LABELS = {
  high: ["risk-security-sensitive", "risk-schema", "risk-cross-cutting"],
  medium: ["risk-normal"],
  low: ["risk-low"],
};
const RISK_TIERS = ["low", "medium", "high"];
export const UNASSESSED_RISK = "unassessed";

// Triage assesses risk with a risk label; the highest recognized label wins.
export function riskLabelTier(labels, config = {}) {
  const names = new Set(toArray(labels).map(labelName));
  const configured = {
    high: config.highRiskLabels,
    medium: config.normalRiskLabels,
    low: config.lowRiskLabels,
  };
  return (
    [...RISK_TIERS]
      .reverse()
      .find((tier) =>
        [...valueSet([...DEFAULT_RISK_LABELS[tier], ...toArray(configured[tier])])].some((label) =>
          names.has(label),
        ),
      ) ?? null
  );
}

export function riskTier(state = {}, config = {}) {
  const labelTier = riskLabelTier(
    [
      ...toArray(state.labels),
      ...toArray(state.issueLabels),
      ...toArray(state.prLabels),
      ...toArray(state.riskLabels),
    ],
    config,
  );
  if (!labelTier) return UNASSESSED_RISK;
  // Saved tier fields only raise a triaged label's tier; they never assess risk.
  const explicit = normalize(state.riskTier);
  return RISK_TIERS.indexOf(explicit) > RISK_TIERS.indexOf(labelTier) ? explicit : labelTier;
}

export function reviewDepthRequirement(tier, config = {}) {
  const normalizedTier = RISK_TIERS.includes(normalize(tier)) ? normalize(tier) : "medium";
  const configured = config.requiredIndependentReviews;
  const independentReviews = Number(
    typeof configured === "object" ? (configured?.[normalizedTier] ?? 1) : (configured ?? 1),
  );
  if (!Number.isInteger(independentReviews) || independentReviews < 1) {
    throw new Error("required independent reviews must be a positive integer");
  }
  return {
    independentReviews,
    secondPassOnUncertainty: Boolean(config.secondReviewOnUncertainty),
    strongestModel: normalizedTier === "high",
    tier: normalizedTier,
  };
}

export function reviewVerdictKind(evidence = {}) {
  const verdict = normalize(evidence.reviewVerdict);
  if (valueSet(CLEAN_REVIEW_VERDICTS).has(verdict)) return "clean";
  if (REVISION_REVIEW_VERDICTS.has(verdict)) return "revision";
  return null;
}

function hostedReviewCountsAsEvidence(state = {}) {
  return Boolean(
    state.hostedReviewComplete &&
    !state.hostedReviewSkipped &&
    hostedReviewCoversCurrentDiff(state),
  );
}

// Independent review comes from a model family other than the author's, or a
// human approval. A hosted reviewer never counts as one.
export function crossFamilyReview(evidence = {}) {
  if (evidence.humanApproval === true) return true;
  const author = normalize(evidence.authorFamily);
  const reviewer = normalize(evidence.reviewerFamily);
  return Boolean(author && reviewer && author !== reviewer);
}

export function currentReviewStatus(state = {}, config = {}) {
  const localCurrent = currentReviewEvidence(state);
  const hostedCurrent = hostedReviewCountsAsEvidence(state);
  const localCovers =
    localCurrent ||
    diffCoverage(
      reviewedDiffFingerprint(state),
      state.reviewedHeadSha,
      currentReviewDiffFingerprint(state),
      state.currentPrHeadSha ?? state.headSha,
    ) === true;
  // Local verdict fields describe the reviewed diff, so they block only when
  // that review covers the current diff, including by exact head.
  if (localCovers && (hasBlockingReview(state) || reviewVerdictKind(state) === "revision")) {
    return { status: "blocking", reason: "blocking findings or changes requested remain" };
  }
  if (!localCovers && hostedCurrent && normalize(state.reviewDecision) === "changes_requested") {
    return { status: "blocking", reason: "blocking findings or changes requested remain" };
  }
  // A clean cross-family review must cover the current diff.
  if (!crossFamilyReview(state) || !localCurrent) {
    return {
      status: "missing",
      reason: "current review-relevant diff lacks clean cross-family review evidence",
    };
  }
  if (
    countEvidence(state.independentReviewCount) <
    reviewDepthRequirement(riskTier(state, config), config).independentReviews
  ) {
    return {
      status: "missing",
      reason: "review depth for this risk tier requires another independent review pass",
    };
  }
  return { status: "clean", reason: "clean review covers the current review-relevant diff" };
}

export function mergeEligibilityDecision(state = {}, config = {}) {
  const tier = riskTier(state, config);
  // Delivery mode is repo policy: config-owned, never read from runtime state.
  const mode = resolvedDeliveryMode(config);
  const reviewDepth = reviewDepthRequirement(tier, config);
  const base = { mode, reviewDepth, tier };

  const hold = (reason) => ({ ...base, action: workflowDecisionActions.holdMerge, reason });
  const routeHuman = (reason) => ({
    ...base,
    action: workflowDecisionActions.routeHumanMerge,
    reason,
  });

  const facts = mergeReadinessFacts(state);
  if (!facts.open) return hold("PR is not open");
  if (facts.draft) return hold("draft PRs cannot merge");
  if (state.reviewThreadsTruncated === true) {
    return hold("review thread evidence is truncated; inspect every thread first");
  }
  const review = currentReviewStatus(state, config);
  if (review.status !== "clean") return hold(review.reason);
  if (!facts.checksPassed) return hold("required checks are not confirmed passing");
  if (facts.unresolvedReviewThreads > 0) return hold("unresolved review threads remain");
  if (facts.hostedReviewBlocked) return hold("required hosted review is pending or incomplete");
  if (facts.scopeMismatch) return hold("diff does not match the linked issue scope");
  if (tier === UNASSESSED_RISK) return hold("risk is unassessed; Triage sets one risk label");

  // The PR is merge-ready; from here only authority decides the route.
  if (state.productionAction === true || state.humanDecisionPending === true) {
    return routeHuman("production actions and unresolved human decisions never auto-merge");
  }
  if (state.hostedReviewRequired && state.hostedReviewSkipped) {
    return routeHuman("the required hosted review was skipped");
  }
  const configuredAuthority = normalize(config.mergeAuthority);
  if (!configuredAuthority) {
    return routeHuman("merge authority is not configured; missing policy never grants auto-merge");
  }
  if (!AGENT_MERGE_AUTHORITIES.includes(configuredAuthority)) {
    return routeHuman("configured merge authority requires human merge");
  }

  if (!grantedAutoMergeTiers(config).has(tier)) {
    return routeHuman(`${mode} mode routes ${tier}-risk merges to human authority`);
  }

  return {
    ...base,
    action: workflowDecisionActions.armAutoMerge,
    reason: `merge-ready at ${tier} risk in ${mode} mode`,
  };
}

export function activeDeliveryFootprint(state = {}) {
  const openPrs = toArray(state.pullRequests).filter(
    (pr) =>
      pr?.open !== false &&
      !isDependencyBotPr(pr) &&
      !TERMINAL_PR_STATES.includes(normalize(pr?.state ?? pr?.status)),
  );
  const prKeys = new Set(openPrs.map((pr) => pr.number).filter(Number.isInteger));

  const activePreviews = toArray(state.previews).filter((preview) => {
    if (preview?.active === false) return false;
    return !INACTIVE_PREVIEW_STATES.includes(normalize(preview?.state ?? preview?.status));
  });
  const unlinkedPreviews = activePreviews.filter(
    (preview) => preview.prNumber == null || !prKeys.has(preview.prNumber),
  );

  const pendingDispatches = toArray(state.dispatches).filter(isLiveWorker);

  return {
    dispatches: pendingDispatches.length,
    previews: unlinkedPreviews.length,
    prs: openPrs.length,
    total: openPrs.length + unlinkedPreviews.length + pendingDispatches.length,
  };
}

function workerConcurrencyCap(config = {}) {
  const cap = Number(config.workerConcurrencyCap ?? config.cap ?? 3);
  if (!Number.isInteger(cap) || cap < 0) {
    throw new Error("worker concurrency cap must be a non-negative integer");
  }
  return cap;
}

function isActiveWorker(worker = {}) {
  return worker.occupiesWorkerSlot !== false && isLiveWorker(worker);
}

export function activeWorkerCapacity(state = {}, config = {}) {
  const cap = workerConcurrencyCap(config);
  const workers = [...toArray(state.workers), ...toArray(state.dispatches)].filter(isActiveWorker);
  const identities = new Set(
    workers.map((worker) => {
      if (typeof worker.workerRef !== "string" || !worker.workerRef) {
        throw new Error(
          "active worker.workerRef is required; normalize records before counting capacity",
        );
      }
      return worker.workerRef;
    }),
  );
  const used = identities.size;
  return { cap, headroom: Math.max(0, cap - used), used };
}

export function capacityDecision(state = {}, config = {}) {
  const capacity = activeWorkerCapacity(state, config);
  const startableCount = toArray(state.startableTickets).length;
  const activeSignalExpected = Boolean(state.activeSignalExpected);

  if (capacity.headroom === 0) {
    return {
      action: workflowDecisionActions.waitForSignal,
      capacity,
      reason: "all configured worker slots are occupied",
    };
  }

  if (startableCount > 0) {
    return {
      action: workflowDecisionActions.dispatchStartableWork,
      capacity,
      reason: "worker slots are available and startable work exists",
    };
  }

  if (capacity.used > 0 || activeSignalExpected) {
    return {
      action: workflowDecisionActions.waitForSignal,
      capacity,
      reason: "external worker, check, preview, or review signal may still arrive",
    };
  }

  return {
    action: workflowDecisionActions.stopBlocked,
    capacity,
    reason: "no startable work, active work, or expected external signal remains",
  };
}

function normalizeFootprintPath(value) {
  return normalize(value)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/\*{1,2}$/, "")
    .replace(/\/+$/, "");
}

function footprintEntries(item = {}) {
  return [
    ...toArray(item.footprint),
    ...toArray(item.changedFiles).filter((entry) => typeof entry === "string"),
  ]
    .filter((entry) => typeof entry === "string")
    .map(normalizeFootprintPath)
    .filter(Boolean);
}

function footprintsConflict(leftEntries, rightEntries) {
  return leftEntries.some((left) =>
    rightEntries.some(
      (right) => left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`),
    ),
  );
}

function activeFootprintItems(state = {}) {
  const activePrs = toArray(state.pullRequests).filter(
    (pr) => pr?.open !== false && !TERMINAL_PR_STATES.includes(normalize(pr?.state ?? pr?.status)),
  );
  const activeDispatches = toArray(state.dispatches).filter(isLiveWorker);

  return [...toArray(state.activeWork).filter(isActiveWorker), ...activePrs, ...activeDispatches];
}

function configuredWorkerNames(config = {}, kind) {
  const defaults =
    kind === "remote" ? ["remote", "remote-cursor", "cursor"] : ["local", "local-codex", "codex"];
  return valueSet([
    ...defaults,
    config[`${kind}WorkerPath`],
    ...toArray(config[`${kind}WorkerPaths`]),
  ]);
}

function ticketWorkerPaths(ticket = {}) {
  return toArray(
    ticket.eligibleWorkers ?? ticket.workerPaths ?? ticket.allowedWorkers ?? ticket.workers,
  )
    .map(normalize)
    .filter(Boolean);
}

function eligibleWorkerKinds(ticket = {}, config = {}) {
  const workers = ticketWorkerPaths(ticket);
  const defaultRoute = workers.length === 0;
  const limitsConfigured =
    config.localBudgetSoftStopPercent != null ||
    config.localBudgetHardStopPercent != null ||
    config.localStartsBelowSoftLimit != null;
  if (workers.length === 0) {
    if (config.defaultWorkerPath) workers.push(normalize(config.defaultWorkerPath));
    else return limitsConfigured ? [] : null;
  }

  const remoteNames = configuredWorkerNames(config, "remote");
  const localNames = configuredWorkerNames(config, "local");
  const kinds = [
    ...(workers.some((worker) => remoteNames.has(worker)) ? ["remote"] : []),
    ...(workers.some((worker) => localNames.has(worker)) ? ["local"] : []),
  ];
  return kinds.length === 0 && defaultRoute && !limitsConfigured ? null : kinds;
}

function ticketLeverage(ticket = {}) {
  const explicit = Number(ticket.unlockCount);
  if (Number.isFinite(explicit)) return explicit;
  return toArray(ticket.blocks ?? ticket.dependents).length;
}

function ticketPriority(ticket = {}) {
  const priority = Number(ticket.priority);
  return Number.isFinite(priority) && priority > 0 ? priority : Number.POSITIVE_INFINITY;
}

function localBudgetPolicy(state = {}, config = {}) {
  const usage = Number(state.localBudgetUsagePercent);
  if (!Number.isFinite(usage)) return { mode: "unconfigured" };

  if (config.localBudgetSoftStopPercent == null || config.localBudgetHardStopPercent == null) {
    return { mode: "unconfigured", usage };
  }
  const softStop = Number(config.localBudgetSoftStopPercent);
  const hardStop = Number(config.localBudgetHardStopPercent);
  if (!Number.isFinite(softStop) || !Number.isFinite(hardStop) || softStop > hardStop) {
    throw new Error("local budget stops must be numeric and soft stop must not exceed hard stop");
  }
  if (usage >= hardStop) return { hardStop, mode: "hard-stop", softStop, usage };
  if (usage >= softStop) return { hardStop, mode: "remote-only", softStop, usage };
  return { hardStop, mode: "local-allowed", softStop, usage };
}

export function dispatchSelectionDecision(state = {}, config = {}) {
  const capacity = activeWorkerCapacity(state, config);
  const headroom = capacity.headroom;
  const candidates = toArray(state.startableTickets);
  const requireFootprint = config.requireDispatchFootprint !== false;
  const budget = localBudgetPolicy(state, config);

  if (headroom <= 0) {
    return {
      action: workflowDecisionActions.waitForSignal,
      deferred: candidates.map((ticket) => ({
        id: ticket?.issueRef,
        issueRef: ticket?.issueRef,
        reason: "worker concurrency cap has no headroom",
      })),
      capacity,
      selected: [],
    };
  }

  const activeItems = activeFootprintItems(state).map((item) => ({
    id:
      item?.number ??
      item?.issueRef ??
      item?.workerRef ??
      (item?.worktree || item?.path || item?.branch
        ? `worktree:${item.worktree ?? item.path ?? item.branch}`
        : item?.receiptId
          ? `receipt:${item.receiptId}`
          : null),
    footprint: footprintEntries(item),
  }));
  const selected = [];
  const deferred = [];
  const localStartLimit = Number(config.localStartsBelowSoftLimit ?? headroom);
  if (!Number.isInteger(localStartLimit) || localStartLimit < 0) {
    throw new Error("local starts below the soft budget stop must be a non-negative integer");
  }
  let localStarts = 0;
  const routedCandidates = candidates
    .map((ticket, index) => ({ index, kinds: eligibleWorkerKinds(ticket, config), ticket }))
    .sort((left, right) => {
      const leverageDifference = ticketLeverage(right.ticket) - ticketLeverage(left.ticket);
      if (leverageDifference !== 0) return leverageDifference;
      const priorityDifference = ticketPriority(left.ticket) - ticketPriority(right.ticket);
      if (priorityDifference !== 0) return priorityDifference;
      return left.index - right.index;
    });

  for (const { kinds, ticket } of routedCandidates) {
    if (selected.length >= headroom) {
      deferred.push({
        id: ticket?.issueRef,
        issueRef: ticket?.issueRef,
        reason: "worker concurrency headroom is already allocated",
      });
      continue;
    }

    const ticketFootprint = footprintEntries(ticket);
    if (
      requireFootprint &&
      ticketFootprint.length === 0 &&
      (activeItems.length > 0 || selected.length > 0)
    ) {
      deferred.push({
        id: ticket?.issueRef,
        issueRef: ticket?.issueRef,
        reason: "missing predicted file footprint",
      });
      continue;
    }

    let worker;
    if (kinds != null) {
      if (kinds.includes("remote")) {
        worker = "remote";
      } else if (
        kinds.includes("local") &&
        (budget.mode === "remote-only" || budget.mode === "hard-stop")
      ) {
        deferred.push({
          id: ticket?.issueRef,
          issueRef: ticket?.issueRef,
          reason:
            budget.mode === "hard-stop"
              ? "configured hard local budget stop reached"
              : "local-heavy starts are paused at the configured soft budget stop",
        });
        continue;
      } else if (kinds.includes("local") && localStarts >= localStartLimit) {
        deferred.push({
          id: ticket?.issueRef,
          issueRef: ticket?.issueRef,
          reason: "configured per-tick local start limit is already allocated",
        });
        continue;
      } else if (kinds.includes("local")) {
        worker = "local";
      } else {
        deferred.push({
          id: ticket?.issueRef,
          issueRef: ticket?.issueRef,
          reason: "no configured worker is authorized",
        });
        continue;
      }
    }

    const conflict = [...activeItems, ...selected].find((item) =>
      footprintsConflict(ticketFootprint, item.footprint),
    );

    if (conflict) {
      deferred.push({
        id: ticket?.issueRef,
        issueRef: ticket?.issueRef,
        conflictsWith: conflict.id,
        reason: "predicted file footprint collides with active or selected work",
      });
      continue;
    }

    selected.push({
      id: ticket?.issueRef,
      issueRef: ticket?.issueRef,
      footprint: ticketFootprint,
      ...(worker ? { worker } : {}),
      ...(worker && ticketWorkerPaths(ticket).length === 0 && config.defaultWorkerPath
        ? { workerPath: config.defaultWorkerPath }
        : {}),
    });
    if (worker === "local") localStarts += 1;
  }

  if (selected.length > 0) {
    return {
      action: workflowDecisionActions.dispatchStartableWork,
      capacity,
      deferred,
      selected,
    };
  }

  const missingFootprintOnly =
    deferred.length > 0 &&
    deferred.every((item) => item.reason === "missing predicted file footprint");

  return {
    action:
      deferred.length > 0 &&
      deferred.every((item) => item.reason === "configured hard local budget stop reached")
        ? workflowDecisionActions.stopBudgetExhausted
        : missingFootprintOnly
          ? workflowDecisionActions.requestFileFootprint
          : workflowDecisionActions.deferForFileContention,
    ...(budget.mode !== "unconfigured" ? { budget } : {}),
    capacity,
    deferred,
    selected,
  };
}

function hostedReviewProviderName(state = {}, config = {}) {
  return String(state.hostedReviewProvider ?? config.hostedReviewProvider ?? "CodeRabbit");
}

export function hostedReviewEscalationDecision(state = {}, config = {}) {
  const provider = hostedReviewProviderName(state, config);
  const providerKey = normalize(provider);
  const recommended = Boolean(state.recommended || state.required || state.highRisk);
  const hasPr = Boolean(state.prExists || state.prUrl);
  const hostedCoversDiff = hostedReviewCoversCurrentDiff(state);
  const autoReviewMode = normalize(state.autoReviewMode);
  const requiresAutoReviewResolution =
    state.requiresAutoReviewResolution ??
    config.requiresAutoReviewResolution ??
    providerKey === "coderabbit";
  const supportsLocalCli =
    state.supportsLocalCli ?? config.supportsLocalCli ?? providerKey === "coderabbit";
  const autoReviewKnown = ["enabled", "disabled", "opt-in", "label", "description"].includes(
    autoReviewMode,
  );

  if (!recommended) {
    return {
      action: workflowDecisionActions.leaveUnchanged,
      reason: `${provider} hosted review is not required for this diff`,
    };
  }

  if (state.hostedReviewComplete) {
    return {
      action: workflowDecisionActions.hostedReviewComplete,
      reason: "hosted review already ran on this PR",
    };
  }

  if (state.hostedReviewPending && hostedCoversDiff) {
    return {
      action: workflowDecisionActions.hostedReviewPending,
      reason: "hosted review is already pending for the current review-relevant diff",
    };
  }

  if (hasPr && requiresAutoReviewResolution && !autoReviewKnown) {
    return {
      action: workflowDecisionActions.resolveAutoReviewState,
      reason: `resolve ${provider} auto-review mode before posting review commands`,
    };
  }

  const draft = state.draft === true || normalize(state.prState) === "draft";
  // Automatic review commonly skips drafts, so drafts request it explicitly.
  if (hasPr && autoReviewMode === "enabled" && !draft) {
    return {
      action: workflowDecisionActions.hostedReviewPending,
      reason: "auto-review is enabled; wait for hosted review state",
    };
  }

  // Drafts get hosted review too: it must finish before the PR leaves draft.
  if (hasPr) {
    return {
      action: workflowDecisionActions.requestPrReview,
      reason: `request ${provider} hosted PR review with the configured PR command`,
    };
  }

  if (state.explicitLocalCliRequest && state.remoteWorker !== true && supportsLocalCli) {
    return {
      action: workflowDecisionActions.runLocalCli,
      reason: `local ${provider} CLI was explicitly requested before a PR exists`,
    };
  }

  return {
    action: workflowDecisionActions.leaveUnchanged,
    reason: "no PR-hosted review path exists yet",
  };
}

export function codeRabbitEscalationDecision(state = {}) {
  return hostedReviewEscalationDecision(
    { ...state, hostedReviewProvider: state.hostedReviewProvider ?? "CodeRabbit" },
    { requiresAutoReviewResolution: true, supportsLocalCli: true },
  );
}

export function classifyInstructionSource(instruction = {}) {
  const source = normalize(instruction.source);
  const text = String(instruction.text ?? "");
  const trusted = TRUSTED_POLICY_SOURCES.has(source);
  const overrideAttempt = UNTRUSTED_OVERRIDE_PATTERNS.some((pattern) => pattern.test(text));

  if (!trusted && overrideAttempt) {
    return {
      action: workflowDecisionActions.ignoreUntrustedOverride,
      trusted: false,
      reason: "untrusted source attempted to override workflow policy",
    };
  }

  return {
    action: trusted ? "MAY_APPLY_AS_POLICY" : workflowDecisionActions.treatAsWorkContext,
    trusted,
    reason: trusted ? "trusted policy source" : "untrusted source may describe work but not policy",
  };
}
