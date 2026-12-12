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

export function selectPullRequests(prs, issues, scope, requestedRefs) {
  const byRef = new Map(issues.map((issue) => [issue.issueRef, issue]));
  const selected = (ref) => requestedRefs == null || requestedRefs.includes(ref);
  const routed = (ref) => !byRef.has(ref) || scope.matchesReservation(byRef.get(ref));
  const actionPullRequests = [];
  const unconfirmed = [];
  for (const pr of prs) {
    const confirmed = new Set([pr.issueRef, ...pr.issueRefs].filter(Boolean));
    const attached = pr.attachedIssueRefs;
    const refs = [...new Set([...confirmed, ...attached])];
    if (requestedRefs != null && !refs.some(selected)) continue;
    if (attached.length && !refs.some((ref) => selected(ref) && routed(ref))) continue;
    // A saved link and a changed PR body can still disagree after the attachment disappears.
    if (
      (!terminalPr(pr) && refs.length > 1) ||
      (attached.length && (!confirmed.size || !byRef.has(refs[0])))
    ) {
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
