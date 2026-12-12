export const ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/;
export const ISSUE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINEAR_ISSUE_NUMBER = 2_147_483_647;

export function parseIssueKey(key) {
  const normalized = String(key ?? "")
    .trim()
    .toUpperCase();
  const match = normalized.match(/^([A-Za-z][A-Za-z0-9]*)-([0-9]+)$/);
  if (!match) throw new Error(`Invalid Linear issue key: ${JSON.stringify(key)}`);
  return { teamKey: match[1], number: Number(match[2]) };
}

export function normalizeIssueRefInput(ref) {
  if (typeof ref === "string") {
    const trimmed = ref.trim();
    if (ISSUE_UUID_PATTERN.test(trimmed)) return { issueUuid: trimmed.toLowerCase() };
    if (ISSUE_KEY_PATTERN.test(trimmed)) return { issueKey: trimmed.toUpperCase() };
    throw new Error(`Invalid Linear issue reference: ${JSON.stringify(ref)}`);
  }
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    throw new Error("Linear issue reference must be an object or string");
  }
  const normalized = {};
  if (ref.issueUuid !== undefined) {
    if (typeof ref.issueUuid !== "string" || !ISSUE_UUID_PATTERN.test(ref.issueUuid)) {
      throw new Error(`Invalid Linear issueUuid: ${JSON.stringify(ref.issueUuid)}`);
    }
    normalized.issueUuid = ref.issueUuid.toLowerCase();
  }
  if (ref.issueKey !== undefined) {
    if (typeof ref.issueKey !== "string" || !ISSUE_KEY_PATTERN.test(ref.issueKey)) {
      throw new Error(`Invalid Linear issueKey: ${JSON.stringify(ref.issueKey)}`);
    }
    normalized.issueKey = ref.issueKey.toUpperCase();
  }
  if (!normalized.issueUuid && !normalized.issueKey) {
    throw new Error("Linear issue reference requires issueKey or issueUuid");
  }
  return normalized;
}

// Linear's `issue(id: ...)` is non-null in the GraphQL schema, so one missing
// alias nulls out the entire aliased response. `issues(filter: ...)` returns
// every existing match in one request and simply omits missing IDs.
export function buildIssuesByRefsFilter(refs = []) {
  const uuids = new Set();
  const numbersByTeam = new Map();

  for (const rawRef of refs) {
    const ref = normalizeIssueRefInput(rawRef);
    if (ref.issueUuid) uuids.add(ref.issueUuid);
    if (ref.issueKey) {
      const { teamKey, number } = parseIssueKey(ref.issueKey);
      if (Number.isSafeInteger(number) && number >= 1 && number <= MAX_LINEAR_ISSUE_NUMBER) {
        if (!numbersByTeam.has(teamKey)) numbersByTeam.set(teamKey, new Set());
        numbersByTeam.get(teamKey).add(number);
      }
    }
  }

  const clauses = [];
  if (uuids.size > 0) {
    clauses.push({ id: { in: [...uuids] } });
  }
  for (const teamKey of [...numbersByTeam.keys()].sort()) {
    clauses.push({
      and: [
        { team: { key: { eq: teamKey } } },
        { number: { in: [...numbersByTeam.get(teamKey)].sort((a, b) => a - b) } },
      ],
    });
  }

  if (clauses.length === 0) return null;
  return clauses.length === 1 ? clauses[0] : { or: clauses };
}

export async function fetchIssuesByRefs(
  request,
  refs,
  query,
  { chunkSize = 50, errorPrefix } = {},
) {
  const deduped = [];
  const seen = new Set();
  for (const rawRef of refs) {
    const ref = normalizeIssueRefInput(rawRef);
    const key = `${ref.issueUuid ?? ""}|${ref.issueKey ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(ref);
  }
  if (deduped.length === 0) return [];

  const nodesById = new Map();
  for (let offset = 0; offset < deduped.length; offset += chunkSize) {
    const chunk = deduped.slice(offset, offset + chunkSize);
    const filter = buildIssuesByRefsFilter(chunk);
    if (!filter) continue;
    let after = null;
    const seenCursors = new Set();
    do {
      let body;
      try {
        body = await request({ query, variables: { filter, after } });
      } catch (error) {
        if (errorPrefix) {
          throw new Error(
            `${errorPrefix}: referenced Linear issue lookup failed; refresh tracker connection or access`,
          );
        }
        throw error;
      }
      if (!body?.data || !Object.hasOwn(body.data, "issues")) {
        throw new Error(
          errorPrefix
            ? `${errorPrefix}: referenced Linear issue lookup returned no issues field`
            : "Linear batched issues query returned no issues field",
        );
      }
      const connection = body.data.issues;
      if (
        !connection ||
        typeof connection !== "object" ||
        Array.isArray(connection) ||
        !Array.isArray(connection.nodes)
      ) {
        throw new Error(
          errorPrefix
            ? `${errorPrefix}: referenced Linear issue lookup returned malformed issue record`
            : "Linear batched issues query returned malformed issues connection",
        );
      }
      for (const node of connection.nodes) {
        if (!node || typeof node !== "object" || Array.isArray(node)) {
          throw new Error(
            errorPrefix
              ? `${errorPrefix}: referenced Linear issue lookup returned malformed issue record`
              : "Linear batched issues query returned malformed issue record",
          );
        }
        const nodeKey =
          typeof node.id === "string" && node.id.trim()
            ? `uuid:${node.id.toLowerCase()}`
            : typeof node.identifier === "string" && node.identifier.trim()
              ? `key:${node.identifier.toUpperCase()}`
              : null;
        if (!nodeKey) {
          throw new Error(
            errorPrefix
              ? `${errorPrefix}: referenced Linear issue lookup returned malformed issue record`
              : "Linear batched issues query returned malformed issue record",
          );
        }
        nodesById.set(nodeKey, node);
      }
      after = connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
      if (connection.pageInfo?.hasNextPage && !after) {
        throw new Error(
          errorPrefix
            ? `${errorPrefix}: referenced Linear issue lookup reported another page without an end cursor`
            : "Linear batched issues query reported another page without an end cursor",
        );
      }
      if (after) {
        if (seenCursors.has(after)) {
          throw new Error(
            errorPrefix
              ? `${errorPrefix}: referenced Linear issue lookup repeated pagination cursor`
              : "Linear batched issues query repeated pagination cursor",
          );
        }
        seenCursors.add(after);
      }
    } while (after);
  }

  return [...nodesById.values()];
}

export function buildAdHocIssueQuery({ includeComments = false } = {}) {
  const commentsField = includeComments
    ? "\n      comments(first: 50) { nodes { id body createdAt updatedAt user { displayName } } }"
    : "";
  return `
query($filter: IssueFilter!, $after: String) {
  issues(first: 50, after: $after, includeArchived: true, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title description url priority estimate createdAt updatedAt archivedAt
      team { id key name }
      project { id name slugId }
      state { name type }
      labels { nodes { name } }
      assignee { displayName }
      attachments(first: 20, filter: { url: { startsWith: "https://github.com/", contains: "/pull/" } }) {
        pageInfo { hasNextPage endCursor }
        nodes { url }
      }
      relations(first: 50) { nodes { type relatedIssue { id identifier state { name type } } } }
      inverseRelations(first: 50) { nodes { type issue { id identifier state { name type } } } }${commentsField}
    }
  }
}`;
}

export async function fetchAdHocIssues(request, ids, { includeComments = false } = {}) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error("issue command requires at least one issue key or UUID");
  }
  const refs = ids.map((id) => normalizeIssueRefInput(id));
  const issues = await fetchIssuesByRefs(request, refs, buildAdHocIssueQuery({ includeComments }));
  const missing = [];
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index];
    const found = issues.some(
      (issue) =>
        (ref.issueUuid && issue.id?.toLowerCase() === ref.issueUuid) ||
        (ref.issueKey && issue.identifier?.toUpperCase() === ref.issueKey),
    );
    if (!found) missing.push(ids[index]);
  }
  return { issues, missing };
}

export function buildIssuesListFilter({
  team,
  states = [],
  labels = [],
  project,
  includeTerminal = false,
} = {}) {
  const clauses = [];
  if (team) {
    clauses.push(
      ISSUE_UUID_PATTERN.test(team)
        ? { team: { id: { eq: team } } }
        : { team: { or: [{ key: { eq: team } }, { name: { eq: team } }] } },
    );
  }
  const normalizedStates = [
    ...new Set(
      states
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (normalizedStates.length > 0) {
    clauses.push({ state: { name: { in: normalizedStates } } });
  } else if (!includeTerminal) {
    clauses.push({ state: { type: { nin: ["completed", "canceled", "duplicate"] } } });
  }
  const normalizedLabels = [
    ...new Set(
      labels
        .flatMap((value) => String(value).split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  for (const label of normalizedLabels) {
    clauses.push({ labels: { some: { name: { eqIgnoreCase: label } } } });
  }
  if (project) {
    clauses.push(
      ISSUE_UUID_PATTERN.test(project)
        ? { project: { id: { eq: project } } }
        : { project: { or: [{ name: { eqIgnoreCase: project } }, { slugId: { eq: project } }] } },
    );
  }
  if (clauses.length === 0) return {};
  return clauses.length === 1 ? clauses[0] : { and: clauses };
}

export async function fetchIssuesList(
  request,
  {
    team,
    states = [],
    labels = [],
    project,
    includeTerminal = false,
    withDescription = false,
    limit = 50,
    after = null,
    all = false,
  } = {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("--limit must be an integer from 1 to 100");
  }
  const filter = buildIssuesListFilter({ team, states, labels, project, includeTerminal });
  const descriptionField = withDescription ? " description" : "";
  const query = `
query($filter: IssueFilter!, $limit: Int!, $after: String) {
  issues(first: $limit, after: $after, filter: $filter) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id identifier title${descriptionField} url priority estimate updatedAt
      team { id key name }
      project { id name slugId }
      state { name type }
      labels { nodes { name } }
      assignee { displayName }
    }
  }
}`;
  const issues = [];
  let cursor = after ?? null;
  let hasNextPage = false;
  let endCursor = null;
  const seenCursors = new Set(cursor ? [cursor] : []);
  do {
    const body = await request({ query, variables: { filter, limit, after: cursor } });
    const page = body?.data?.issues;
    if (!page || !Array.isArray(page.nodes)) {
      throw new Error("Linear issues query returned no issues connection");
    }
    issues.push(...page.nodes);
    hasNextPage = Boolean(page.pageInfo?.hasNextPage);
    endCursor = page.pageInfo?.endCursor ?? null;
    if (all && hasNextPage && !endCursor) {
      throw new Error("Linear issues query reported another page without an end cursor");
    }
    if (all && hasNextPage) {
      if (seenCursors.has(endCursor)) {
        throw new Error("Linear issues query repeated pagination cursor");
      }
      seenCursors.add(endCursor);
      cursor = endCursor;
    } else {
      cursor = null;
    }
  } while (cursor);
  return {
    issues,
    hasNextPage: all ? false : hasNextPage,
    endCursor: all ? null : endCursor,
  };
}

// Attachments can change independently of the cached ticket body.
export async function linkOpenPrAttachments(request, openPrs) {
  const query = `query($urls: [String!]!, $after: String) {
    attachments(first: 100, after: $after, filter: { url: { in: $urls } }) {
      pageInfo { hasNextPage endCursor }
      nodes { url issue { identifier } }
    }
  }`;
  for (let offset = 0; offset < openPrs.length; offset += 50) {
    const batch = openPrs.slice(offset, offset + 50);
    if (batch.some((pr) => !pr.url)) throw new Error("GitHub returned an open PR without a URL");
    const byUrl = new Map(batch.map((pr) => [pr.url, pr]));
    const urls = [...byUrl.keys()];
    const cursors = new Set();
    let after = null;
    while (true) {
      const response = await request({ query, variables: { urls, after } });
      const page = response?.data?.attachments;
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean")
        throw new Error("Linear returned an incomplete PR attachment connection");
      for (const attachment of page.nodes) {
        if (!attachment?.url) throw new Error("Linear returned a PR attachment without a URL");
        const pr = byUrl.get(attachment.url);
        if (!pr) continue;
        const issueKey = attachment.issue?.identifier;
        if (typeof issueKey !== "string" || !ISSUE_KEY_PATTERN.test(issueKey))
          throw new Error(`Linear returned an invalid ticket for PR #${pr.number}`);
        const key = issueKey.toUpperCase();
        const attached = (pr.attachedIssues ??= []);
        if (!attached.some((ref) => ref.issueKey === key)) attached.push({ issueKey: key });
      }
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
      if (!after || cursors.has(after))
        throw new Error("Linear PR attachments reported a missing or repeated pagination cursor");
      cursors.add(after);
    }
  }
}
