import { terminalPr } from "./delivery-progress.mjs";
import { issueStateName, linearIssueMatchesRoute } from "./linear-snapshot.mjs";

const normalize = (value) =>
  String(value ?? "")
    .trim()
    .toLowerCase();
const identifier = (issue) => issue.issueRef;
const identifiers = (values) => (values == null ? null : new Set(values));

export function linearDispatchScope(snapshot = {}, state = {}) {
  const linear = snapshot.linear ?? {};
  const scope = linear.candidateScope ?? {};
  const routeLabel = scope.routeLabel ?? linear.activeScope?.routeLabel;
  const candidateIds = identifiers(linear.candidateIssueRefs);
  const requestedIds = identifiers(state.scopeIssueRefs);
  const states = new Set((scope.states ?? linear.statesFilter ?? []).map(normalize));
  const matchesReservation = (issue) => linearIssueMatchesRoute(issue, routeLabel);
  const matchesCandidate = (issue) =>
    matchesReservation(issue) &&
    (candidateIds == null || candidateIds.has(identifier(issue))) &&
    (requestedIds == null || requestedIds.has(identifier(issue))) &&
    (states.size === 0 || states.has(normalize(issueStateName(issue))));

  return { matchesCandidate, matchesReservation };
}

export function selectPullRequests(prs, issues, scope, requestedRefs, savedPrs = []) {
  const savedByNumber = new Map(savedPrs.map((pr) => [pr.number, pr]));
  const byRef = new Map(issues.map((issue) => [issue.issueRef, issue]));
  const selected = (ref) => requestedRefs == null || requestedRefs.includes(ref);
  const routed = (ref) => !byRef.has(ref) || scope.matchesReservation(byRef.get(ref));
  const relevant = (ref) => selected(ref) && routed(ref);
  const actionPullRequests = [];
  const unconfirmed = [];
  for (const pr of prs) {
    const confirmed = new Set([pr.issueRef, ...pr.issueRefs].filter(Boolean));
    const attached = pr.attachedIssueRefs.filter(relevant);
    if (pr.attachedIssueRefs.length) {
      if (!attached.length && ![...confirmed].some(relevant)) continue;
    } else if (requestedRefs != null && ![...confirmed].some(selected)) continue;
    // The collector unions saved and body links. Several explicit links are valid,
    // but a new owner outside a previously recorded set needs confirmation.
    const saved = savedByNumber.get(pr.number);
    const prior = new Set(saved ? [saved.issueRef, ...saved.issueRefs].filter(Boolean) : []);
    const ownershipChanged =
      prior.size > 0 && !terminalPr(pr) && [...confirmed].some((ref) => !prior.has(ref));
    if (ownershipChanged || attached.some((ref) => !confirmed.has(ref) || !byRef.has(ref))) {
      unconfirmed.push(pr);
      continue;
    }
    actionPullRequests.push(pr);
  }
  return { actionPullRequests, unconfirmed };
}

export function restrictLinearDag(dag, scope) {
  if (!dag) return dag;
  for (const node of dag.nodes) {
    if (scope.matchesCandidate(node)) continue;
    node.startable = false;
    node.startableBlockers.push("outside requested delivery scope");
  }
  const candidates = new Set(dag.nodes.filter(scope.matchesCandidate).map((node) => node.id));
  dag.starts = dag.starts.filter((id) => candidates.has(id));
  dag.readyStarts = dag.readyStarts.filter((id) => candidates.has(id));
  return dag;
}
