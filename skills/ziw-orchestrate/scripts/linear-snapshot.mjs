import { fetchIssuesByRefs, ISSUE_KEY_PATTERN, ISSUE_UUID_PATTERN } from "./linear-batch.mjs";
import {
  computeNextSyncCursor,
  DEFAULT_FULL_REFRESH_TTL_MS,
  indexRawIssues,
  issueCacheKey,
  isTerminalOrArchived,
  LINEAR_CACHE_VERSION,
  mergeDeltaIssues,
  patchInverseRelationStates,
  pruneTerminalIssues,
  readLinearCache,
  TEAM_CACHE_TTL_MS,
  TERMINAL_STATE_TYPES,
  writeIssueBodies,
  writeLinearCache,
} from "./linear-cache.mjs";

const TEAM_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const FOOTPRINT_HEADINGS = new Set([
  "predicted file footprint",
  "file footprint",
  "likely files",
  "likely files packages artifacts",
]);

const REQUIRED_SECTIONS = [
  "outcome",
  "in scope",
  "out of scope",
  "acceptance criteria",
  "checks",
  "likely files",
  "dependencies",
];
const KNOWN_SECTION_NAMES = new Set([...REQUIRED_SECTIONS, ...FOOTPRINT_HEADINGS]);

function ticketHeading(line) {
  const markdown = line.match(/^(#{1,6})\s+(.+?)\s*$/);
  if (markdown) return { level: markdown[1].length, name: normalizeHeading(markdown[2]) };
  const bold = line.match(/^\s*(?:[-*]\s+)?\*\*(.+?)\*\*\s*:?\s*(.*)$/);
  const name = bold && normalizeHeading(bold[1]);
  return KNOWN_SECTION_NAMES.has(name) ? { level: 2, name, content: bold[2] } : null;
}

export function missingTicketSections(description = "") {
  const headings = new Map();
  let current;
  let level = 0;
  let fence = null;
  for (const line of String(description).split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) {
      if (current && line.trim()) headings.set(current, true);
      continue;
    }
    const heading = ticketHeading(line);
    if (heading) {
      const { name } = heading;
      const section = FOOTPRINT_HEADINGS.has(name) ? "likely files" : name;
      if (!REQUIRED_SECTIONS.includes(section)) {
        if (heading.level <= level) current = undefined;
        continue;
      }
      current = section;
      level = heading.level;
      if (!headings.has(current)) headings.set(current, false);
      if (heading.content?.trim()) headings.set(current, true);
    } else if (line.trim() && current) headings.set(current, true);
  }
  return REQUIRED_SECTIONS.filter((heading) => !headings.get(heading));
}

// Planner inputs may name an issue's workflow state through any of these fields.
export const issueStateName = (issue) =>
  issue?.state?.name ?? issue?.state ?? issue?.status ?? issue?.workflowState;
export const issueStateType = (issue) => issue?.stateType ?? issue?.state?.type;

const normalizeHeading = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(and|or)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const compact = (values) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];
const PROSE_TOKENS = new Set(["n/a", "and/or", "either/or", "e.g", "i.e", "etc", "w/", "w/o"]);
const isPlainFootprintEntry = (value) =>
  !/\s/.test(value) &&
  !value.includes("://") &&
  !PROSE_TOKENS.has(value.toLowerCase()) &&
  (value.includes("/") || /^[.\w-]+\.[\w-]+$/.test(value));
// Over-capturing a path only adds a collision check; missing one lets overlapping
// work run in parallel, so bullets yield every path-like token they contain.
const bulletPaths = (text) =>
  text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split(/\s+/)
    .map((token) => token.replace(/^[("'[]+|[)"'\],;:.]+$/g, ""))
    .filter(isPlainFootprintEntry);

export function extractLinearFootprint(description = "") {
  const lines = String(description).split(/\r?\n/);
  const entries = [];
  let sectionLevel = 0;
  let fence = null;

  for (const line of lines) {
    const fenceMarker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fenceMarker) {
      if (!fence) fence = fenceMarker;
      else if (fenceMarker[0] === fence[0] && fenceMarker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;

    const heading = ticketHeading(line);
    if (heading) {
      const { level } = heading;
      if (sectionLevel && level <= sectionLevel) sectionLevel = 0;
      if (!sectionLevel && FOOTPRINT_HEADINGS.has(heading.name)) {
        sectionLevel = level;
      }
      if (sectionLevel && heading.content) {
        entries.push(
          ...[...heading.content.matchAll(/`([^`]+)`/g)]
            .map((match) => match[1].trim())
            .filter((entry) => entry && !/\s/.test(entry)),
          ...bulletPaths(heading.content.replace(/`[^`]*`/g, " ")),
        );
      }
      continue;
    }
    if (!sectionLevel) continue;

    const codeSpans = [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim());
    entries.push(...codeSpans.filter((span) => span && !/\s/.test(span)));

    const bullet = line.match(/^\s*[-*]\s+(.+?)\s*$/)?.[1];
    if (bullet) entries.push(...bulletPaths(bullet.replace(/`[^`]*`/g, " ")));
  }

  return compact(entries);
}

export async function resolveLinearTeam(request, selector) {
  const uuid = TEAM_UUID.test(selector);
  const query = uuid
    ? `query($team: ID!) {
        teams(first: 2, filter: { id: { eq: $team } }) { nodes { id key name } }
      }`
    : `query($team: String!) {
        teams(first: 2, filter: { or: [{ key: { eq: $team } }, { name: { eq: $team } }] }) {
          nodes { id key name }
        }
      }`;
  const body = await request({ query, variables: { team: selector } });
  const teams = body.data?.teams?.nodes ?? [];
  if (teams.length === 0) {
    throw new Error(`Linear team ${JSON.stringify(selector)} was not found`);
  }
  if (teams.length > 1) {
    throw new Error(`Linear team ${JSON.stringify(selector)} is ambiguous`);
  }
  return teams[0];
}

const LINEAR_ISSUES_QUERY = `
query($teamId: ID!, $after: String) {
  issues(first: 100, after: $after, filter: {
    team: { id: { eq: $teamId } },
    state: { type: { nin: ["completed", "canceled", "duplicate"] } }
  }) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title description url priority estimate updatedAt
      state { name type }
      labels { nodes { name } }
      assignee { displayName }
      inverseRelations(first: 250) {
        pageInfo { hasNextPage }
        nodes { type issue { id identifier state { type } } }
      }
    }
  }
}`;

const LINEAR_ISSUES_DELTA_QUERY = `
query($teamId: ID!, $updatedAfter: DateTimeOrDuration!, $after: String) {
  issues(
    first: 100,
    after: $after,
    includeArchived: true,
    filter: {
      team: { id: { eq: $teamId } },
      updatedAt: { gte: $updatedAfter }
    }
  ) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title description url priority estimate updatedAt archivedAt trashed
      state { name type }
      labels { nodes { name } }
      assignee { displayName }
      inverseRelations(first: 250) {
        pageInfo { hasNextPage }
        nodes { type issue { id identifier state { type } } }
      }
    }
  }
}`;

const CLOSED_BLOCKER_TYPES = ["canceled", "duplicate"];
const MAX_DUPLICATE_HOPS = 10;

const LINEAR_BATCH_RELATIONS_QUERY = `
query($filter: IssueFilter!, $after: String) {
  issues(first: 50, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier
      team { id }
      state { type }
      relations(first: 50) {
        pageInfo { hasNextPage }
        nodes { type relatedIssue { id identifier team { id } state { type } } }
      }
    }
  }
}`;

const LINEAR_BATCH_BLOCKER_STATES_QUERY = `
query($filter: IssueFilter!, $after: String) {
  issues(first: 50, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier trashed
      state { type }
    }
  }
}`;

const closedBlockerRefs = (rawIssues) => {
  const byId = new Map();
  for (const issue of rawIssues ?? []) {
    for (const relation of issue.inverseRelations?.nodes ?? []) {
      if (
        relation.type === "blocks" &&
        CLOSED_BLOCKER_TYPES.includes(relation.issue?.state?.type) &&
        relation.issue?.identifier
      ) {
        const key = relation.issue.identifier;
        if (!byId.has(key)) byId.set(key, issueReference(relation.issue));
      }
    }
  }
  return [...byId.entries()];
};

// A canceled or duplicate blocker still blocks through the open issue it
// duplicates, even across teams or duplicate chains. It is satisfied only when
// the chain ends at completed work or at no open issue at all.
export async function resolveClosedBlockers(
  request,
  rawIssues,
  { cachedRelations, teamId, lookups = new Map() } = {},
) {
  const starting = closedBlockerRefs(rawIssues);
  if (starting.length === 0) return new Map();

  const chains = starting.map(([id, ref]) => ({
    startId: id,
    currentId: id,
    currentRef: ref,
    seen: new Set(),
    resolved: false,
    result: null,
  }));

  const lookupCached = (id, ref) => {
    const uuidLower = ref?.issueUuid?.toLowerCase();
    const keyUpper = id.toUpperCase();
    if (uuidLower && lookups.has(uuidLower)) {
      const byUuid = lookups.get(uuidLower);
      if (byUuid || !lookups.has(keyUpper)) return byUuid;
    }
    if (lookups.has(keyUpper)) return lookups.get(keyUpper);
    if (cachedRelations && Object.hasOwn(cachedRelations, keyUpper)) {
      const cached = cachedRelations[keyUpper];
      lookups.set(keyUpper, cached);
      if (cached?.id) lookups.set(String(cached.id).toLowerCase(), cached);
      return cached;
    }
    return undefined;
  };

  while (chains.some((chain) => !chain.resolved)) {
    const activeChains = chains.filter((chain) => !chain.resolved);
    const pendingByKey = new Map();
    for (const chain of activeChains) {
      if (lookupCached(chain.currentId, chain.currentRef) !== undefined) continue;
      const keyUpper = chain.currentId.toUpperCase();
      if (!pendingByKey.has(keyUpper)) pendingByKey.set(keyUpper, chain.currentRef);
    }

    if (pendingByKey.size > 0) {
      const fetched = await fetchIssuesByRefs(
        request,
        [...pendingByKey.values()],
        LINEAR_BATCH_RELATIONS_QUERY,
      );
      for (const issue of fetched) {
        if (issue.relations?.pageInfo?.hasNextPage) {
          throw new Error(`Linear issue ${issue.identifier} has more than 50 relations`);
        }
        if (issue.identifier) {
          const upper = issue.identifier.toUpperCase();
          lookups.set(upper, issue);
          const duplicateRelations = (issue.relations?.nodes ?? []).filter(
            (relation) => relation.type === "duplicate",
          );
          const allTargetsSameTeam = duplicateRelations.every(
            (relation) => relation.relatedIssue?.team?.id === teamId,
          );
          if (cachedRelations && teamId && issue.team?.id === teamId && allTargetsSameTeam) {
            cachedRelations[upper] = issue;
          }
        }
        if (issue.id) lookups.set(String(issue.id).toLowerCase(), issue);
      }
      for (const [keyUpper, ref] of pendingByKey.entries()) {
        const uuidLower = ref?.issueUuid?.toLowerCase();
        const foundByUuid = Boolean(uuidLower && lookups.get(uuidLower));
        const foundByKey = Boolean(lookups.get(keyUpper));
        if (!foundByUuid && !foundByKey) {
          lookups.set(keyUpper, null);
          if (uuidLower) lookups.set(uuidLower, null);
        }
      }
    }

    for (const chain of activeChains) {
      const issue = lookupCached(chain.currentId, chain.currentRef);
      if (!issue) throw new Error(`Linear blocker ${chain.currentId} was not found`);
      chain.seen.add(chain.currentId.toUpperCase());
      const canonical = (issue.relations?.nodes ?? []).find(
        (relation) => relation.type === "duplicate",
      )?.relatedIssue;
      const canonicalType = canonical?.state?.type;
      if (!canonical || canonicalType === "completed") {
        chain.resolved = true;
        chain.result = null;
        continue;
      }
      if (!CLOSED_BLOCKER_TYPES.includes(canonicalType)) {
        chain.resolved = true;
        chain.result = issueReference(canonical);
        continue;
      }
      if (chain.seen.has(canonical.identifier.toUpperCase())) {
        chain.resolved = true;
        chain.result = null;
        continue;
      }
      if (chain.seen.size >= MAX_DUPLICATE_HOPS) {
        throw new Error(
          `Linear blocker ${chain.startId} has a duplicate chain over ${MAX_DUPLICATE_HOPS} hops`,
        );
      }
      chain.currentId = canonical.identifier;
      chain.currentRef = issueReference(canonical);
    }
  }

  return new Map(chains.map((chain) => [chain.startId, chain.result]));
}

function resolveBlocker(relation, closedBlockers) {
  const id = relation.issue.identifier;
  const type = relation.issue?.state?.type;
  if (type === "completed") return null;
  if (!CLOSED_BLOCKER_TYPES.includes(type)) return issueReference(relation.issue);
  return closedBlockers.get(id) ?? null;
}

const issueReference = (issue) => ({
  ...(issue.id ? { issueUuid: issue.id } : {}),
  ...(issue.identifier ? { issueKey: issue.identifier } : {}),
});
const referenceId = (reference) => reference.issueKey ?? reference.issueUuid;

export function normalizeLinearIssue(issue, closedBlockers = new Map()) {
  if (issue.inverseRelations?.pageInfo?.hasNextPage) {
    throw new Error(`Linear issue ${issue.identifier} has more than 250 inverse relations`);
  }
  return {
    ...issueReference(issue),
    title: issue.title,
    url: issue.url,
    state: issue.state?.name,
    stateType: issue.state?.type,
    priority: issue.priority,
    estimate: issue.estimate ?? null,
    labels: (issue.labels?.nodes ?? []).map((label) => label.name),
    assignee: issue.assignee?.displayName ?? null,
    footprint: extractLinearFootprint(issue.description),
    missingSections: missingTicketSections(issue.description),
    blockedBy: [
      ...new Map(
        (issue.inverseRelations?.nodes ?? [])
          .filter((relation) => relation.type === "blocks")
          .map((relation) => resolveBlocker(relation, closedBlockers))
          .filter((reference) => reference && referenceId(reference) !== issue.identifier)
          .map((reference) => [referenceId(reference), reference]),
      ).values(),
    ],
    updatedAt: issue.updatedAt,
  };
}

const normalizedLabels = (issue) => {
  const labels =
    issue.labels == null ? [] : Array.isArray(issue.labels) ? issue.labels : [issue.labels];
  return labels.map((label) =>
    String(typeof label === "string" ? label : (label?.name ?? ""))
      .trim()
      .toLowerCase(),
  );
};

export function linearIssueMatchesRoute(issue, routeLabel) {
  if (!routeLabel) return true;
  const normalizedRoute = routeLabel.trim().toLowerCase();
  return normalizedLabels(issue).includes(normalizedRoute);
}

function selectUnroutedIssueIds(issues, states, routeLabel) {
  if (!routeLabel) return [];
  const normalizedRoute = routeLabel.trim().toLowerCase();
  const namespace = normalizedRoute.includes("/") ? `${normalizedRoute.split("/")[0]}/` : null;
  const stateSet = new Set(states);
  return issues
    .filter(
      (issue) =>
        (stateSet.size === 0 ? issue.stateType === "unstarted" : stateSet.has(issue.state)) &&
        !normalizedLabels(issue).some(
          (label) => label === normalizedRoute || (namespace && label.startsWith(namespace)),
        ),
    )
    .map((issue) => issue.issueKey);
}

function selectLinearCandidates(issues, states, routeLabel) {
  const stateSet = new Set(states);
  return issues.filter(
    (issue) =>
      (stateSet.size === 0 || stateSet.has(issue.state)) &&
      linearIssueMatchesRoute(issue, routeLabel),
  );
}

export function selectScopedLinearIssues(issues, states = [], routeLabel) {
  const primary = selectLinearCandidates(issues, states, routeLabel);
  const selected = new Set(primary.map(referenceId));
  const directBlockers = new Set(
    primary.flatMap((issue) => (issue.blockedBy ?? []).map(referenceId)),
  );
  return issues.filter(
    (issue) => selected.has(referenceId(issue)) || directBlockers.has(referenceId(issue)),
  );
}

export function selectActiveLinearIssues(issues, routeLabel) {
  const active = issues.filter(
    (issue) =>
      !TERMINAL_STATE_TYPES.includes(issue.stateType) &&
      Boolean(
        issue.stateType === "started" ||
        issue.activeClaim ||
        issue.delegated ||
        issue.assignedWorker ||
        issue.workerSession ||
        issue.agentSession,
      ),
  );
  const scopedActive = active.filter((issue) => linearIssueMatchesRoute(issue, routeLabel));

  const selected = new Set(scopedActive.map(referenceId));
  const directBlockers = new Set(
    scopedActive.flatMap((issue) => (issue.blockedBy ?? []).map(referenceId)),
  );
  return issues.filter(
    (issue) => selected.has(referenceId(issue)) || directBlockers.has(referenceId(issue)),
  );
}

const rawIssueMatchesRoute = (rawIssue, routeLabel) =>
  linearIssueMatchesRoute({ labels: rawIssue.labels?.nodes ?? [] }, routeLabel);

const isPrimaryRawIssue = (rawIssue, stateSet, routeLabel) => {
  if (!rawIssueMatchesRoute(rawIssue, routeLabel)) return false;
  const candidate = stateSet.size === 0 || stateSet.has(rawIssue.state?.name);
  const active =
    !TERMINAL_STATE_TYPES.includes(rawIssue.state?.type) && rawIssue.state?.type === "started";
  return candidate || active;
};

const rawMatchesRef = (rawIssue, ref) =>
  (ref.issueUuid && rawIssue.id?.toLowerCase() === ref.issueUuid) ||
  (ref.issueKey && rawIssue.identifier?.toUpperCase() === ref.issueKey);

async function paginateTeamIssues(request, query, baseVariables) {
  const nodes = [];
  let after = null;
  const seenCursors = new Set();
  do {
    const body = await request({ query, variables: { ...baseVariables, after } });
    const page = body.data?.issues;
    if (!page) throw new Error("Linear issues query returned no issues connection");
    nodes.push(...page.nodes);
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
    if (page.pageInfo?.hasNextPage && !after) {
      throw new Error("Linear issues query reported another page without an end cursor");
    }
    if (after) {
      if (seenCursors.has(after)) {
        throw new Error("Linear issues query repeated pagination cursor");
      }
      seenCursors.add(after);
    }
  } while (after);
  return nodes;
}

export async function loadLinearSnapshot({
  request,
  selector,
  states = [],
  routeLabel,
  issueRefs = [],
  issueRefPaths = [],
  cacheFile = null,
  endpoint = "",
  credentialScope = "",
  forceRefresh = false,
  fullRefreshTtlMs = DEFAULT_FULL_REFRESH_TTL_MS,
  bodiesDir = null,
  now = () => Date.now(),
}) {
  const parsedRefs = parseIssueRefs(issueRefs, issueRefPaths);
  const syncStartedMs = now();
  const existingCache =
    cacheFile && !forceRefresh
      ? readLinearCache(cacheFile, { endpoint, selector, credentialScope })
      : null;
  const teamResolvedMs = existingCache
    ? Date.parse(existingCache.teamResolvedAt ?? existingCache.fullSyncAt ?? "")
    : Number.NaN;
  const canReuseTeam = Boolean(
    existingCache?.team?.id &&
    Number.isFinite(teamResolvedMs) &&
    syncStartedMs - teamResolvedMs < TEAM_CACHE_TTL_MS,
  );
  const team = canReuseTeam ? existingCache.team : await resolveLinearTeam(request, selector);
  const teamResolvedAt = canReuseTeam
    ? (existingCache.teamResolvedAt ?? existingCache.fullSyncAt)
    : new Date(syncStartedMs).toISOString();

  const fullSyncMs = existingCache ? Date.parse(existingCache.fullSyncAt ?? "") : Number.NaN;
  const lastSyncMs = existingCache ? Date.parse(existingCache.lastSyncAt ?? "") : Number.NaN;
  const canUseDelta = Boolean(
    existingCache &&
    existingCache.team.id === team.id &&
    Number.isFinite(fullSyncMs) &&
    Number.isFinite(lastSyncMs) &&
    syncStartedMs - fullSyncMs < fullRefreshTtlMs,
  );

  let cacheState;
  const deltaUpdatedIds = new Set();
  if (canUseDelta) {
    const deltaNodes = await paginateTeamIssues(request, LINEAR_ISSUES_DELTA_QUERY, {
      teamId: team.id,
      updatedAfter: existingCache.lastSyncAt,
    });
    for (const node of deltaNodes) {
      if (node.id) deltaUpdatedIds.add(String(node.id).toLowerCase());
      if (node.identifier) deltaUpdatedIds.add(String(node.identifier).toUpperCase());
    }
    cacheState = mergeDeltaIssues(existingCache, deltaNodes);
    cacheState.team = team;
    cacheState.credentialScope = credentialScope;
    cacheState.teamResolvedAt = teamResolvedAt;
    cacheState.lastSyncAt = computeNextSyncCursor(syncStartedMs, existingCache.lastSyncAt);
  } else {
    const fetchedOpen = await paginateTeamIssues(request, LINEAR_ISSUES_QUERY, {
      teamId: team.id,
    });
    cacheState = {
      v: LINEAR_CACHE_VERSION,
      endpoint,
      credentialScope,
      selector,
      team,
      teamResolvedAt,
      fullSyncAt: new Date(syncStartedMs).toISOString(),
      lastSyncAt: computeNextSyncCursor(syncStartedMs),
      openIssues: indexRawIssues(fetchedOpen),
      terminalIssues: {},
      blockerRelations: {},
    };
  }

  const stateSet = new Set(states);
  const refreshedExternalBlockers = new Set();
  const teamKeyPrefix = team.key ? `${String(team.key).toUpperCase()}-` : null;
  const openIssueKeys = new Set();
  const openIssueUuids = new Set();
  const terminalIssueKeys = new Set();
  const terminalIssueUuids = new Set();
  for (const raw of Object.values(cacheState.openIssues)) {
    if (raw.identifier) openIssueKeys.add(raw.identifier.toUpperCase());
    if (raw.id) openIssueUuids.add(String(raw.id).toLowerCase());
  }
  for (const raw of Object.values(cacheState.terminalIssues)) {
    if (raw.identifier) terminalIssueKeys.add(raw.identifier.toUpperCase());
    if (raw.id) terminalIssueUuids.add(String(raw.id).toLowerCase());
  }

  // Cross-team blockers (whether open or terminal) are outside this team's
  // delta stream, so refresh their current state in one batched query when
  // cached issues reference them.
  const refreshCrossTeamBlockers = async (targets) => {
    if (!canUseDelta || targets.length === 0) return;
    const toRefresh = [];
    for (const raw of targets) {
      for (const rel of raw.inverseRelations?.nodes ?? []) {
        if (rel.type !== "blocks" || !rel.issue) continue;
        const keyUpper = rel.issue.identifier?.toUpperCase();
        const uuidLower = rel.issue.id?.toLowerCase();
        const isSameTeam =
          (keyUpper &&
            (openIssueKeys.has(keyUpper) ||
              terminalIssueKeys.has(keyUpper) ||
              deltaUpdatedIds.has(keyUpper) ||
              (teamKeyPrefix && keyUpper.startsWith(teamKeyPrefix)))) ||
          (uuidLower &&
            (openIssueUuids.has(uuidLower) ||
              terminalIssueUuids.has(uuidLower) ||
              deltaUpdatedIds.has(uuidLower)));
        if (isSameTeam) continue;
        const dedupeKey = uuidLower ?? keyUpper;
        if (!dedupeKey || refreshedExternalBlockers.has(dedupeKey)) continue;
        refreshedExternalBlockers.add(dedupeKey);
        toRefresh.push(issueReference(rel.issue));
      }
    }
    if (toRefresh.length === 0) return;
    const refreshed = await fetchIssuesByRefs(
      request,
      toRefresh,
      LINEAR_BATCH_BLOCKER_STATES_QUERY,
      { errorPrefix: "cross-team blocker refresh" },
    );
    patchInverseRelationStates(cacheState.openIssues, refreshed);
  };

  const getRawIssues = () => Object.values(cacheState.openIssues);
  const selectPrimaryRelevant = () =>
    getRawIssues().filter(
      (raw) =>
        isPrimaryRawIssue(raw, stateSet, routeLabel) ||
        parsedRefs.some(({ reference }) => rawMatchesRef(raw, reference)),
    );

  await refreshCrossTeamBlockers(selectPrimaryRelevant());
  const primaryRelevant = selectPrimaryRelevant();
  const sharedBlockerLookups = new Map();
  const closedBlockers = await resolveClosedBlockers(request, primaryRelevant, {
    cachedRelations: cacheState.blockerRelations,
    teamId: team.id,
    lookups: sharedBlockerLookups,
  });

  const resolvedRawKeys = new Set(primaryRelevant.map(issueCacheKey).filter(Boolean));
  const collectDirectBlockerRaws = (sourceRaws) => {
    const directIds = new Set();
    for (const raw of sourceRaws) {
      for (const rel of raw.inverseRelations?.nodes ?? []) {
        if (rel.type !== "blocks") continue;
        const resolved = resolveBlocker(rel, closedBlockers);
        if (resolved?.issueKey) directIds.add(resolved.issueKey.toUpperCase());
        if (resolved?.issueUuid) directIds.add(resolved.issueUuid.toLowerCase());
      }
    }
    return getRawIssues().filter((raw) => {
      const cacheKey = issueCacheKey(raw);
      if (cacheKey && resolvedRawKeys.has(cacheKey)) return false;
      return (
        (raw.identifier && directIds.has(raw.identifier.toUpperCase())) ||
        (raw.id && directIds.has(String(raw.id).toLowerCase()))
      );
    });
  };

  const directBlockerRaws = collectDirectBlockerRaws(primaryRelevant);
  if (directBlockerRaws.length > 0) {
    await refreshCrossTeamBlockers(directBlockerRaws);
    const refreshedDirectRaws = collectDirectBlockerRaws(primaryRelevant);
    const moreClosed = await resolveClosedBlockers(request, refreshedDirectRaws, {
      cachedRelations: cacheState.blockerRelations,
      teamId: team.id,
      lookups: sharedBlockerLookups,
    });
    for (const [id, target] of moreClosed) closedBlockers.set(id, target);
    for (const raw of refreshedDirectRaws) {
      const key = issueCacheKey(raw);
      if (key) resolvedRawKeys.add(key);
    }
  }

  let rawIssues = getRawIssues();
  let issues = rawIssues.map((issue) => normalizeLinearIssue(issue, closedBlockers));
  const candidateIssues = selectLinearCandidates(issues, states, routeLabel).map(
    ({ issueKey, issueUuid }) => ({
      ...(issueKey ? { issueKey } : {}),
      ...(issueUuid ? { issueUuid } : {}),
    }),
  );

  const {
    issues: referencedIssues,
    rawIssues: referencedRawIssues,
    diagnostics,
  } = await loadReferencedIssues({
    request,
    parsedRefs,
    knownIssues: issues,
    cachedTerminalIssues: canUseDelta ? cacheState.terminalIssues : {},
    cacheState: cacheFile ? cacheState : null,
    teamId: team.id,
    cachedRelations: cacheState.blockerRelations,
    blockerLookups: sharedBlockerLookups,
  });

  // If a fetched referenced issue matches the candidate scope and is blocked by an
  // open team issue whose closed blockers were not yet resolved, resolve them now.
  const referencedPrimary = selectLinearCandidates(referencedIssues, states, routeLabel);
  if (referencedPrimary.length > 0) {
    const referencedBlockerIds = new Set(
      referencedPrimary.flatMap((issue) =>
        (issue.blockedBy ?? []).flatMap((dep) => [
          ...(dep.issueKey ? [dep.issueKey.toUpperCase()] : []),
          ...(dep.issueUuid ? [dep.issueUuid.toLowerCase()] : []),
        ]),
      ),
    );
    const extraRaws = getRawIssues().filter((raw) => {
      const key = issueCacheKey(raw);
      if (key && resolvedRawKeys.has(key)) return false;
      return (
        (raw.identifier && referencedBlockerIds.has(raw.identifier.toUpperCase())) ||
        (raw.id && referencedBlockerIds.has(String(raw.id).toLowerCase()))
      );
    });
    if (extraRaws.length > 0) {
      await refreshCrossTeamBlockers(extraRaws);
      const refreshedExtraRaws = getRawIssues().filter((raw) => {
        const key = issueCacheKey(raw);
        if (key && resolvedRawKeys.has(key)) return false;
        return (
          (raw.identifier && referencedBlockerIds.has(raw.identifier.toUpperCase())) ||
          (raw.id && referencedBlockerIds.has(String(raw.id).toLowerCase()))
        );
      });
      const extraClosed = await resolveClosedBlockers(request, refreshedExtraRaws, {
        cachedRelations: cacheState.blockerRelations,
        teamId: team.id,
        lookups: sharedBlockerLookups,
      });
      for (const [id, target] of extraClosed) closedBlockers.set(id, target);
      rawIssues = getRawIssues();
      issues = rawIssues.map((issue) => normalizeLinearIssue(issue, closedBlockers));
    }
  }

  if (cacheFile) {
    writeLinearCache(cacheFile, cacheState);
  }

  const metadata = [...issues, ...referencedIssues];
  const observedIssues = [
    ...new Map(metadata.map((issue) => [referenceId(issue), issue])).values(),
  ];
  let activeIssues = selectActiveLinearIssues(issues, routeLabel);
  let scopedIssues = selectScopedLinearIssues(observedIssues, states, routeLabel);
  let issueMetadata = metadata.map(({ issueKey, issueUuid, labels, state, stateType }) => ({
    ...(issueKey ? { issueKey } : {}),
    ...(issueUuid ? { issueUuid } : {}),
    labels,
    state,
    stateType,
  }));

  let resolvedBodiesDir;
  if (bodiesDir) {
    const bodyTargetIds = new Set(
      [...scopedIssues, ...activeIssues, ...referencedIssues].flatMap((issue) => [
        ...(issue.issueKey ? [issue.issueKey.toUpperCase()] : []),
        ...(issue.issueUuid ? [issue.issueUuid.toLowerCase()] : []),
      ]),
    );
    const rawByIdentity = new Map();
    for (const raw of [...rawIssues, ...referencedRawIssues]) {
      const matched =
        (raw.identifier && bodyTargetIds.has(raw.identifier.toUpperCase())) ||
        (raw.id && bodyTargetIds.has(String(raw.id).toLowerCase()));
      if (!matched) continue;
      const key = issueCacheKey(raw);
      if (key) rawByIdentity.set(key, raw);
    }
    const written = writeIssueBodies(bodiesDir, [...rawByIdentity.values()]);
    resolvedBodiesDir = written.bodiesDir;
    const attachBodyFile = (item) => {
      const bodyFile =
        (item.issueKey && written.bodyPathByRef.get(item.issueKey.toUpperCase())) ||
        (item.issueUuid && written.bodyPathByRef.get(item.issueUuid.toLowerCase()));
      return bodyFile ? { ...item, bodyFile } : item;
    };
    scopedIssues = scopedIssues.map(attachBodyFile);
    activeIssues = activeIssues.map(attachBodyFile);
    issueMetadata = issueMetadata.map(attachBodyFile);
  }

  return {
    team: team.key,
    teamId: team.id,
    teamName: team.name,
    ...(resolvedBodiesDir ? { bodiesDir: resolvedBodiesDir } : {}),
    statesFilter: states,
    candidateScope: { routeLabel: routeLabel ?? null, states },
    candidateIssues,
    identityDiagnostics: diagnostics,
    issueMetadata,
    unroutedIssueIds: selectUnroutedIssueIds(issues, states, routeLabel),
    includesDirectBlockers: true,
    activeScope: { routeLabel: routeLabel ?? null },
    activeIssues,
    issues: scopedIssues,
  };
}

const MAX_REFERENCED_ISSUES = 50;
const LINEAR_BATCH_REFERENCED_ISSUES_QUERY = `
query($filter: IssueFilter!, $after: String) {
  issues(first: 50, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title description url priority estimate updatedAt archivedAt trashed
      team { id }
      state { name type }
      labels { nodes { name } }
      assignee { displayName }
      inverseRelations(first: 250) {
        pageInfo { hasNextPage }
        nodes { type issue { id identifier state { type } } }
      }
    }
  }
}`;

function parseIssueRefs(issueRefs, issueRefPaths) {
  if (!Array.isArray(issueRefs)) throw new Error("Referenced Linear issues must be an array");
  if (
    !Array.isArray(issueRefPaths) ||
    issueRefPaths.some((path) => typeof path !== "string" || !path.trim())
  )
    throw new Error("Referenced Linear issue source paths must be nonblank strings");
  return issueRefs.map((ref, index) => {
    if (
      !ref ||
      typeof ref !== "object" ||
      Array.isArray(ref) ||
      Object.keys(ref).some((name) => !["issueKey", "issueUuid"].includes(name)) ||
      (!ref.issueKey && !ref.issueUuid) ||
      (ref.issueKey !== undefined &&
        (typeof ref.issueKey !== "string" || !ISSUE_KEY_PATTERN.test(ref.issueKey))) ||
      (ref.issueUuid !== undefined &&
        (typeof ref.issueUuid !== "string" || !ISSUE_UUID_PATTERN.test(ref.issueUuid)))
    )
      throw new Error("Referenced Linear issues require valid typed issueKey or issueUuid fields");
    return {
      reference: {
        ...(ref.issueKey ? { issueKey: ref.issueKey.toUpperCase() } : {}),
        ...(ref.issueUuid ? { issueUuid: ref.issueUuid.toLowerCase() } : {}),
      },
      path: issueRefPaths[index] ?? `issueRefs/${index}`,
    };
  });
}

async function loadReferencedIssues({
  request,
  parsedRefs,
  knownIssues,
  cachedTerminalIssues,
  cacheState,
  teamId,
  cachedRelations,
  blockerLookups,
}) {
  const matches = (ref, issue) =>
    (ref.issueUuid && issue.issueUuid?.toLowerCase() === ref.issueUuid) ||
    (ref.issueKey && issue.issueKey?.toUpperCase() === ref.issueKey);
  const conflicts = (ref, issue) =>
    (ref.issueKey && issue?.issueKey && issue.issueKey.toUpperCase() !== ref.issueKey) ||
    (ref.issueUuid && issue?.issueUuid && issue.issueUuid.toLowerCase() !== ref.issueUuid);
  const hasRequestedIdentity = (ref, issue) =>
    matches(ref, issue) && (!ref.issueKey || issue.issueKey) && (!ref.issueUuid || issue.issueUuid);

  const cachedTerminalList = Object.values(cachedTerminalIssues ?? {});
  const cachedNormalized = cachedTerminalList.map((raw) => ({
    raw,
    normalized: normalizeLinearIssue(raw),
  }));

  const unresolvedRefs = [];
  const unresolvedIds = new Set();
  let firstUnresolvedPath = null;
  const cachedHits = new Map();

  for (const { reference: ref, path } of parsedRefs) {
    if (knownIssues.some((issue) => matches(ref, issue) && conflicts(ref, issue))) {
      throw new Error(`${path}: referenced Linear issue identity conflicts with tracker evidence`);
    }
    const knownMatch = knownIssues.find((issue) => matches(ref, issue));
    if (knownMatch && hasRequestedIdentity(ref, knownMatch)) continue;

    if (
      cachedNormalized.some(
        ({ normalized }) => matches(ref, normalized) && conflicts(ref, normalized),
      )
    ) {
      throw new Error(`${path}: referenced Linear issue identity conflicts with tracker evidence`);
    }
    const cachedMatch = cachedNormalized.find(({ normalized }) => matches(ref, normalized));
    if (cachedMatch && hasRequestedIdentity(ref, cachedMatch.normalized)) {
      const key = issueCacheKey(cachedMatch.raw);
      if (key) cachedHits.set(key, cachedMatch);
      continue;
    }

    const id = ref.issueUuid ?? ref.issueKey;
    if (!unresolvedIds.has(id)) {
      unresolvedIds.add(id);
      unresolvedRefs.push(ref);
      firstUnresolvedPath ??= path;
    }
  }

  if (unresolvedIds.size > MAX_REFERENCED_ISSUES) {
    throw new Error(`Referenced Linear issue lookup exceeds ${MAX_REFERENCED_ISSUES} issues`);
  }

  let fetchedRaw = [];
  if (unresolvedRefs.length > 0) {
    fetchedRaw = await fetchIssuesByRefs(
      request,
      unresolvedRefs,
      LINEAR_BATCH_REFERENCED_ISSUES_QUERY,
      { errorPrefix: firstUnresolvedPath },
    );
  }

  const nonTerminalFetched = fetchedRaw.filter((raw) => !isTerminalOrArchived(raw));
  const referencedClosedBlockers =
    nonTerminalFetched.length > 0
      ? await resolveClosedBlockers(request, nonTerminalFetched, {
          cachedRelations,
          teamId,
          lookups: blockerLookups,
        })
      : new Map();

  if (cacheState && teamId) {
    for (const raw of fetchedRaw) {
      if (raw.team?.id === teamId && isTerminalOrArchived(raw) && !raw.trashed) {
        const key = issueCacheKey(raw);
        if (key) cacheState.terminalIssues[key] = raw;
      }
    }
    cacheState.terminalIssues = pruneTerminalIssues(cacheState.terminalIssues);
  }

  const fetchedEntries = fetchedRaw.map((raw) => ({
    raw,
    normalized: normalizeLinearIssue(raw, referencedClosedBlockers),
  }));
  const extraEntries = [...cachedHits.values(), ...fetchedEntries];

  const results = [];
  const rawResults = [];
  const addedResultKeys = new Set();
  const diagnostics = new Map();

  for (const { reference: ref, path } of parsedRefs) {
    if (knownIssues.some((issue) => matches(ref, issue) && conflicts(ref, issue))) {
      throw new Error(`${path}: referenced Linear issue identity conflicts with tracker evidence`);
    }
    if (
      extraEntries.some(({ normalized }) => matches(ref, normalized) && conflicts(ref, normalized))
    ) {
      throw new Error(`${path}: referenced Linear issue identity conflicts with tracker evidence`);
    }
    const knownMatch = knownIssues.find((issue) => matches(ref, issue));
    const extraMatch = extraEntries.find(({ normalized }) => matches(ref, normalized));

    if (knownMatch && hasRequestedIdentity(ref, knownMatch)) continue;

    if (!extraMatch || !hasRequestedIdentity(ref, extraMatch.normalized)) {
      const diagnostic = {
        code: "REFERENCED_ISSUE_NOT_FOUND",
        path,
        ...ref,
        blockingStarts: true,
      };
      diagnostics.set(JSON.stringify(diagnostic), diagnostic);
      continue;
    }

    const dedupeKey = issueCacheKey(extraMatch.raw) ?? referenceId(extraMatch.normalized);
    if (!addedResultKeys.has(dedupeKey)) {
      addedResultKeys.add(dedupeKey);
      results.push(extraMatch.normalized);
      rawResults.push(extraMatch.raw);
    }
  }

  return {
    issues: results,
    rawIssues: rawResults,
    diagnostics: [...diagnostics.values()].sort(
      (left, right) =>
        left.path.localeCompare(right.path) ||
        (left.issueUuid ?? left.issueKey).localeCompare(right.issueUuid ?? right.issueKey),
    ),
  };
}
