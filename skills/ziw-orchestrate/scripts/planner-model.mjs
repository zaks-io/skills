import { buildIssueCatalog } from "./issue-catalog.mjs";
import { possibleIssueLinks } from "./delivery-identity.mjs";
import { isLiveWorker } from "./worker-lifecycle.mjs";
import { retiredPr } from "./pr-history.mjs";

const array = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
const terminal = (record) => !isLiveWorker(record);
const footprint = (record) => [...new Set(array(record.footprint))].sort();

const identityNames = new Map(
  [
    "issueKey",
    "issueUuid",
    "sessionId",
    "receiptId",
    "prNumber",
    "previewId",
    "linkedIssues",
    "attachedIssues",
    "scopeIssues",
    "candidateIssues",
  ].map((name) => [name.toLowerCase(), name]),
);
export function assertIdentityFieldNames(value, path = "input") {
  if (value == null || typeof value !== "object") return;
  for (const [name, child] of Object.entries(value)) {
    const canonical = identityNames.get(name.toLowerCase());
    if (canonical && canonical !== name)
      throw new Error(`${path}/${name}: identity field must be named ${canonical}`);
    assertIdentityFieldNames(child, `${path}/${name}`);
  }
}

export function normalizePlannerModel({ snapshot = {}, state = {} } = {}) {
  assertIdentityFieldNames(snapshot, "snapshot");
  assertIdentityFieldNames(state, "state");
  if (snapshot.v !== 3)
    throw new Error(
      "snapshot/v: retired format; regenerate the snapshot with the current collector",
    );
  const records = [];
  const collect = (values, path) =>
    array(values).forEach((record, index) => {
      records.push({ record, path: `${path}/${index}` });
      for (const [position, dependency] of array(record.blockedBy).entries())
        records.push({ record: dependency, path: `${path}/${index}/blockedBy/${position}` });
    });
  for (const name of ["issues", "activeIssues", "issueMetadata"])
    collect(snapshot.linear?.[name], `snapshot/linear/${name}`);
  for (const name of ["tickets", "linearIssues", "activeLinearIssues", "startableTickets"])
    collect(state[name], `state/${name}`);
  const catalog = buildIssueCatalog(records);
  const observedIssues = [
    ...array(snapshot.linear?.issues ?? state.tickets ?? state.linearIssues),
    ...array(snapshot.linear?.activeIssues),
    ...array(snapshot.linear?.issueMetadata),
  ];
  const diagnostics = [...array(snapshot.linear?.identityDiagnostics)];
  const normalize = (record, path, kind) => {
    const {
      issueKey: _issueKey,
      issueUuid: _issueUuid,
      linkedIssues: _linkedIssues,
      attachedIssues: _attachedIssues,
      blockedBy: _blockedBy,
      ...metadata
    } = record;
    const resolved = catalog.resolve(record, path);
    const normalized = {
      ...metadata,
      issueRef: resolved.issueRef ?? null,
      issueKey: resolved.issueKey,
      issueUuid: resolved.issueUuid,
      footprint: footprint(record),
      ...(kind === "issue"
        ? {
            activeClaim: Boolean(record.activeClaim),
            blockedByRefs: [
              ...new Set(
                array(record.blockedBy)
                  .filter((dependency) => !["completed", "canceled"].includes(dependency.stateType))
                  .map(
                    (dependency, index) =>
                      catalog.resolve(dependency, `${path}/blockedBy/${index}`).issueRef,
                  ),
              ),
            ],
          }
        : {}),
    };
    const linked = array(record.linkedIssues).map((reference, index) => ({
      ...catalog.resolve(reference, `${path}/linkedIssues/${index}`),
      path: `${path}/linkedIssues/${index}`,
    }));
    normalized.issueRefs = [...new Set(linked.map((reference) => reference.issueRef))];
    normalized.possibleIssueRefs = possibleIssueLinks(normalized, catalog);
    if (kind === "worker") {
      const statuses = [record.state, record.status].filter((value) => value != null);
      const explicitlyLive = statuses.some((value) =>
        ["running", "active", "started"].includes(String(value).trim().toLowerCase()),
      );
      if (
        explicitlyLive &&
        (record.returned === true ||
          record.stopped === true ||
          statuses.some((value) => !isLiveWorker({ state: value })))
      )
        throw new Error(`${path}: contradictory worker lifecycle; refresh provider status`);
      const live = !terminal(record) && record.occupiesWorkerSlot !== false;
      if (live && !record.sessionId && !record.receiptId)
        throw new Error(`${path}: live worker needs explicit sessionId or receiptId`);
      normalized.workerRef = record.sessionId
        ? `session:${record.sessionId}`
        : record.receiptId
          ? `receipt:${record.receiptId}`
          : live
            ? `observation:${path}`
            : null;
    }
    if (kind === "issue" && (record.sessionId || record.receiptId))
      normalized.workerRef = record.sessionId
        ? `session:${record.sessionId}`
        : `receipt:${record.receiptId}`;
    const relevantPr =
      kind === "pr" &&
      (!path.startsWith("state/") ||
        array(snapshot.prs).some((pr) => pr.number === record.number) ||
        !retiredPr(state, record.number, observedIssues));
    if (
      ((kind === "worker" && !terminal(record)) || relevantPr) &&
      resolved.unresolvedUuid &&
      catalog.hasPartialAliases
    )
      diagnostics.push({
        code: "ISSUE_ALIAS_REQUIRED",
        path,
        issueUuid: resolved.issueUuid,
        blockingStarts: true,
      });
    if (relevantPr && catalog.hasPartialAliases)
      for (const reference of linked.filter((reference) => reference.unresolvedUuid))
        diagnostics.push({
          code: "ISSUE_ALIAS_REQUIRED",
          path: reference.path,
          issueUuid: reference.issueUuid,
          blockingStarts: true,
        });
    if (kind === "pr") {
      if (!Number.isInteger(record.number) || record.number < 1)
        throw new Error(`${path}: PR number required`);
      // Reverse links reserve work even when the PR explicitly names a different ticket.
      normalized.attachedIssueRefs = array(record.attachedIssues).map(
        (reference, index) =>
          catalog.resolve(reference, `${path}/attachedIssues/${index}`).issueRef,
      );
      normalized.possibleIssueRefs = [
        ...new Set([...normalized.possibleIssueRefs, ...normalized.attachedIssueRefs]),
      ];
      normalized.isDraft = Boolean(record.isDraft ?? record.draft ?? record.draftState === "draft");
      normalized.state = record.state ?? "open";
      normalized.open = record.open ?? true;
      normalized.headSha = record.headSha ?? record.headRefOid ?? record.currentPrHeadSha;
    }
    return normalized;
  };
  const map = (values, kind, path) =>
    array(values).map((record, index) => normalize(record, `${path}/${index}`, kind));
  const linear = { ...snapshot.linear };
  for (const name of ["issues", "activeIssues", "issueMetadata"])
    if (snapshot.linear?.[name] != null)
      linear[name] = map(snapshot.linear[name], "issue", `snapshot/linear/${name}`);
  if (snapshot.linear?.candidateIssues != null)
    linear.candidateIssueRefs = snapshot.linear.candidateIssues.map(
      (reference, index) =>
        catalog.resolve(reference, `snapshot/linear/candidateIssues/${index}`).issueRef,
    );
  delete linear.candidateIssues;
  const normalizedState = { ...state };
  if (state.preparations != null)
    normalizedState.preparations = map(state.preparations, "preparation", "state/preparations");
  for (const name of ["tickets", "linearIssues", "activeLinearIssues", "startableTickets"])
    if (state[name] != null) normalizedState[name] = map(state[name], "issue", `state/${name}`);
  for (const name of ["dispatches"])
    if (state[name] != null) normalizedState[name] = map(state[name], "worker", `state/${name}`);
  for (const [name, kind] of [
    ["pullRequests", "pr"],
    ["worktrees", "worktree"],
    ["previews", "preview"],
  ])
    if (state[name] != null) normalizedState[name] = map(state[name], kind, `state/${name}`);
  if (state.scopeIssues != null)
    normalizedState.scopeIssueRefs = state.scopeIssues.map((reference, index) => {
      const resolved = catalog.resolve(reference, `state/scopeIssues/${index}`);
      if (!catalog.has(resolved.issueRef))
        diagnostics.push({
          code: "REQUESTED_ISSUE_UNKNOWN",
          path: `state/scopeIssues/${index}`,
          blockingStarts: true,
        });
      return resolved.issueRef;
    });
  delete normalizedState.scopeIssues;
  if (state.reviewEvidenceChecks != null)
    normalizedState.reviewEvidenceChecks = state.reviewEvidenceChecks.map((record, index) =>
      normalize(record, `state/reviewEvidenceChecks/${index}`, "evidence"),
    );
  const normalizedSnapshot = {
    ...snapshot,
    v: 3,
    linear,
    prs: map(snapshot.prs, "pr", "snapshot/prs"),
    worktrees: map(snapshot.worktrees, "worktree", "snapshot/worktrees"),
  };
  const prs = [...normalizedSnapshot.prs, ...array(normalizedState.pullRequests)];
  const workerNames = ["dispatches"];
  for (const name of workerNames) {
    for (const [index, worker] of array(normalizedState[name]).entries()) {
      if (!worker.issueRef && worker.issueRefs.length === 0 && worker.prNumber != null) {
        const refs = [
          ...new Set(
            prs
              .filter((pr) => pr.number === worker.prNumber)
              .flatMap((pr) => [pr.issueRef, ...pr.issueRefs])
              .filter(Boolean),
          ),
        ];
        worker.issueRef = refs.length === 1 ? refs[0] : null;
        worker.issueRefs = refs;
        if (refs.length) worker.possibleIssueRefs = [];
      }
    }
  }
  const workers = workerNames.flatMap((name) => array(normalizedState[name])).filter(isLiveWorker);
  const claims = [
    ...array(normalizedSnapshot.linear?.issues),
    ...array(normalizedSnapshot.linear?.activeIssues),
    ...array(normalizedState.tickets ?? normalizedState.linearIssues),
    ...array(normalizedState.activeLinearIssues),
  ].filter(
    (issue) =>
      issue.activeClaim &&
      (issue.sessionId || issue.receiptId) &&
      !["completed", "canceled", "duplicate"].includes(issue.stateType ?? issue.state?.type),
  );
  let linked;
  do {
    linked = false;
    for (const worker of workers.filter((item) => !item.issueRef && item.issueRefs.length === 0)) {
      const peers = [...workers, ...claims].filter(
        (peer) =>
          (worker.sessionId && worker.sessionId === peer.sessionId) ||
          (worker.receiptId && worker.receiptId === peer.receiptId),
      );
      const refs = [
        ...new Set(peers.flatMap((peer) => [peer.issueRef, ...peer.issueRefs]).filter(Boolean)),
      ];
      if (refs.length) {
        worker.issueRef = refs.length === 1 ? refs[0] : null;
        worker.issueRefs = refs;
        worker.possibleIssueRefs = [];
        linked = true;
      }
    }
  } while (linked);
  for (const name of workerNames) {
    for (const [index, worker] of array(normalizedState[name]).entries()) {
      if (
        isLiveWorker(worker) &&
        worker.occupiesWorkerSlot !== false &&
        !worker.issueRef &&
        worker.issueRefs.length === 0 &&
        worker.possibleIssueRefs.length === 0
      )
        diagnostics.push({
          code: "WORKER_ISSUE_UNRESOLVED",
          path: `state/${name}/${index}`,
          blockingStarts: true,
        });
    }
  }
  return {
    snapshot: normalizedSnapshot,
    state: normalizedState,
    diagnostics,
  };
}
