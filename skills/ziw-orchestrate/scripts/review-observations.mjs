import { isDeepStrictEqual } from "node:util";
import { diffCoverage } from "./workflow-contract.mjs";

const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const hasIdentity = (value) => Boolean(value?.sessionId || value?.receiptId);
const overlaps = (left, right) =>
  ["sessionId", "receiptId"].some((key) => nonempty(left[key]) && left[key] === right[key]);
const sameReview = (left, right) =>
  overlaps(left, right) &&
  ["sessionId", "receiptId"].every((key) => !left[key] || !right[key] || left[key] === right[key]);
const identity = (request) =>
  Object.fromEntries(
    ["sessionId", "receiptId"].filter((key) => request[key]).map((key) => [key, request[key]]),
  );
const fail = (message) => {
  throw new Error(message);
};

export function recordReviewRequest(state, pr, request) {
  const allowed = new Set(["sessionId", "receiptId", "headSha", "reviewDiffFingerprint", "status"]);
  if (Object.keys(request).some((key) => !allowed.has(key)))
    fail("unsupported review request field");
  if (
    !["running", "failed", "stopped"].includes(request.status) ||
    !nonempty(request.headSha) ||
    !nonempty(request.reviewDiffFingerprint) ||
    !hasIdentity(request)
  )
    fail(
      "a review request needs confirmed status, headSha, reviewDiffFingerprint, and a sessionId or receiptId",
    );
  const prior = state.reviewRequestsByPr?.[pr];
  const previousRequests = prior?.previousRequests ?? [];
  if (previousRequests.some((old) => overlaps(old, request)))
    fail("this review identity was superseded; recover the current review");
  const matching = prior && sameReview(prior, request);
  const sameDiff = prior?.reviewDiffFingerprint === request.reviewDiffFingerprint;
  const compatibleHead = prior?.headSha == null || prior.headSha === request.headSha;
  const enrich = prior?.status === "running" && !hasIdentity(prior) && sameDiff && compatibleHead;
  if (prior && overlaps(prior, request) && (!matching || !sameDiff || !compatibleHead))
    fail("review identity conflicts with the saved session, head, or diff");
  if (
    request.status !== "running" &&
    (!prior || !(matching || enrich) || !sameDiff || !compatibleHead)
  )
    fail("review failure does not match the saved request");
  if (prior?.status === "running" && sameDiff && !(matching || enrich))
    fail("a review is already running for this diff; recover its saved session");
  if (matching && prior.status === "completed") {
    if (request.status === "running") {
      state.reviewRequestsByPr[pr] = { ...prior, ...identity(request) };
      return;
    }
    fail("a completed review cannot be changed to failed or stopped");
  }
  if (matching && ["failed", "stopped"].includes(prior.status) && request.status === "running")
    fail("a failed or stopped review needs a fresh review session");
  const history = [...previousRequests];
  if (hasIdentity(prior) && !matching) history.push(identity(prior));
  (state.reviewRequestsByPr ??= {})[pr] = {
    ...(matching ? identity(prior) : {}),
    ...request,
    ...(history.length ? { previousRequests: history } : {}),
  };
}

export function recordReviewResult(state, pr, evidence) {
  const allowed = new Set([
    "sessionId",
    "receiptId",
    "reviewedHeadSha",
    "reviewedDiffFingerprint",
    "reviewVerdict",
    "independentReviewCount",
    "blockingFindings",
  ]);
  if (Object.keys(evidence).some((key) => !allowed.has(key)))
    fail("unsupported review result field");
  if (
    !nonempty(evidence.reviewedHeadSha) ||
    !nonempty(evidence.reviewedDiffFingerprint) ||
    !["APPROVE", "NEEDS REVISION"].includes(evidence.reviewVerdict) ||
    !Number.isInteger(evidence.independentReviewCount) ||
    evidence.independentReviewCount < 1
  )
    fail(
      "a review result needs reviewedHeadSha, reviewedDiffFingerprint, verdict, and independentReviewCount",
    );
  const request = state.reviewRequestsByPr?.[pr];
  if (request?.previousRequests?.some((old) => overlaps(old, evidence)))
    fail("this review identity was superseded; recover the current review");
  if (
    !request ||
    request.reviewDiffFingerprint !== evidence.reviewedDiffFingerprint ||
    request.headSha !== evidence.reviewedHeadSha ||
    !sameReview(request, evidence)
  )
    fail("review result does not match the saved request session, head, and diff");
  const verifiedIdentity = { ...identity(request), ...identity(evidence) };
  const result = {
    ...evidence,
    ...verifiedIdentity,
    blockingFindings: evidence.reviewVerdict === "NEEDS REVISION",
  };
  if (evidence.blockingFindings != null && evidence.blockingFindings !== result.blockingFindings)
    fail("review verdict contradicts its blocking findings");
  if (request.status === "completed") {
    const { authorResponses, ...saved } = state.reviewEvidenceByPr?.[pr] ?? {};
    if (isDeepStrictEqual({ ...saved, ...verifiedIdentity }, result)) {
      state.reviewEvidenceByPr[pr] = { ...result, ...(authorResponses ? { authorResponses } : {}) };
      state.reviewRequestsByPr[pr] = { ...request, ...verifiedIdentity };
      return;
    }
    fail("the completed review has a different result; recover the review session");
  }
  if (request.status !== "running") fail("the review request is not running");
  // A new review replaces the evidence, so an earlier author response never carries over.
  (state.reviewEvidenceByPr ??= {})[pr] = result;
  state.reviewRequestsByPr[pr] = { ...request, ...verifiedIdentity, status: "completed" };
}

// The author answers whether its own code changed materially since the saved
// review, after handling its findings. Minor answers close the review; a
// material one gets a review of only that change.
export function recordReviewResponse(state, pr, response) {
  const evidence = state.reviewEvidenceByPr?.[pr];
  if (!["APPROVE", "NEEDS REVISION"].includes(evidence?.reviewVerdict))
    fail("record the review result before the author's response to it");
  // Reviews migrated from beb146d have no identity; every review recorded since does.
  const anonymous = !hasIdentity(evidence) && !hasIdentity(response);
  if (!anonymous && !sameReview(evidence, response))
    fail("this response answers a different review; recover the current one");
  const request = state.reviewRequestsByPr?.[pr];
  const answered = {
    headSha: response.headSha,
    reviewDiffFingerprint: response.reviewDiffFingerprint,
  };
  const sameDiff = (entry) =>
    diffCoverage(
      entry.reviewDiffFingerprint,
      entry.headSha,
      answered.reviewDiffFingerprint,
      answered.headSha,
    ) !== false;
  if (request?.status === "running" && sameDiff(request))
    fail("a review of this diff is running; record its result instead");
  const saved = evidence.authorResponses ?? [];
  const replay = saved.some(
    (entry) =>
      entry.headSha === answered.headSha &&
      entry.reviewDiffFingerprint === answered.reviewDiffFingerprint &&
      entry.change === response.change,
  );
  if (replay) return;
  // Answers are cumulative since the review, so a material change stays material.
  if (response.change === "minor" && saved.some((entry) => entry.change === "material"))
    fail("the code already changed materially since this review; answer material");
  const earlier = saved.filter((entry) => !sameDiff(entry));
  state.reviewEvidenceByPr[pr] = {
    ...evidence,
    authorResponses: [...earlier, { ...answered, change: response.change }],
  };
}
