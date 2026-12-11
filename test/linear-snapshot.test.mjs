import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  extractLinearFootprint,
  missingTicketSections,
  loadLinearSnapshot,
  linearIssueMatchesRoute,
  resolveLinearTeam,
  selectActiveLinearIssues,
  selectScopedLinearIssues,
} from "../skills/ziw-orchestrate/scripts/linear-snapshot.mjs";
import { planTick } from "../skills/ziw-orchestrate/scripts/tick-plan.mjs";

function filterMatchesIssue(filter, record) {
  if (!filter || !record) return false;
  if (Array.isArray(filter.or))
    return filter.or.some((clause) => filterMatchesIssue(clause, record));
  if (Array.isArray(filter.and)) {
    return filter.and.every((clause) => filterMatchesIssue(clause, record));
  }
  if (filter.id?.in) {
    return Boolean(record.id && filter.id.in.includes(String(record.id).toLowerCase()));
  }
  if (filter.team?.key?.eq) {
    const teamKey = String(record.identifier ?? "")
      .split("-")[0]
      .toUpperCase();
    return teamKey === String(filter.team.key.eq).toUpperCase();
  }
  if (filter.number?.in) {
    const number = Number(String(record.identifier ?? "").split("-")[1]);
    return filter.number.in.includes(number);
  }
  return false;
}

function batchedLookupNodes(filter, records) {
  return Object.values(records).filter((record) => record && filterMatchesIssue(filter, record));
}

function collectFilterRefs(filter) {
  const refs = [];
  if (!filter) return refs;
  if (Array.isArray(filter.or)) return filter.or.flatMap(collectFilterRefs);
  if (filter.id?.in) refs.push(...filter.id.in);
  if (Array.isArray(filter.and)) {
    const team = filter.and.find((clause) => clause.team?.key?.eq)?.team?.key?.eq;
    const numbers = filter.and.find((clause) => clause.number?.in)?.number?.in ?? [];
    if (team) refs.push(...numbers.map((number) => `${team}-${number}`));
  }
  return refs;
}

test("ticket completeness accepts a title, nested detail and fenced checks without treating fenced headings as sections", () => {
  const body = `# Ticket\n## Outcome\nFixed\n## In scope\nFix\n## Out of scope\nOther changes\n## Acceptance criteria\nWorks\n## Checks\n\`\`\`sh\npnpm test\n\`\`\`\n## Likely files\n### Backend\n- src/api.ts\n## Dependencies\nNone`;
  assert.deepEqual(missingTicketSections(body), []);
  assert.deepEqual(missingTicketSections(body.replace("## Outcome\nFixed", "## Outcome")), [
    "outcome",
  ]);
  assert.deepEqual(
    missingTicketSections(
      body.replace("## Dependencies\nNone", "\`\`\`md\n## Dependencies\nNone\n\`\`\`"),
    ),
    ["dependencies"],
  );
});

test("ticket completeness accepts bold section labels and ignores labels inside fences", () => {
  const body = `**Outcome:** Fixed
**In scope**
Fix
**Out of scope:** Other changes
**Acceptance criteria:** Works
**Checks:**
\`\`\`sh
pnpm test
\`\`\`
**Dependencies:** None
**Likely files:**
- src/api.ts`;
  assert.deepEqual(missingTicketSections(body), []);
  assert.deepEqual(extractLinearFootprint(body), ["src/api.ts"]);
  assert.deepEqual(
    missingTicketSections(
      body.replace("**Dependencies:** None", "\`\`\`md\n**Dependencies:** None\n\`\`\`"),
    ),
    ["dependencies"],
  );
});

test("bold content stays inside ticket sections and footprint bullets", () => {
  for (const heading of ["##", "###"]) {
    const body = `${heading} Outcome
**Expected:** Search returns matching results.
${heading} In scope
Fix search
${heading} Out of scope
Other changes
${heading} Acceptance criteria
- **Given** an existing result, searching finds it.
${heading} Checks
**Run:** \`pnpm test\`
${heading} Likely files
- **Backend:** \`api/search.ts\`
- \`api/search.test.ts\`
**Dependencies:** None
- \`not/a/footprint.ts\``;
    assert.deepEqual(missingTicketSections(body), []);
    assert.deepEqual(extractLinearFootprint(body), ["api/search.ts", "api/search.test.ts"]);
  }
});

test("extractLinearFootprint accepts current and legacy footprint headings", () => {
  assert.deepEqual(
    extractLinearFootprint(`
## Likely files, packages, or artifacts

* \`.github/workflows/sdk-publish.yml\`
* \`packages/sdk/package.json\`

## In scope

Publish the SDK.
`),
    [".github/workflows/sdk-publish.yml", "packages/sdk/package.json"],
  );
  assert.deepEqual(
    extractLinearFootprint(`
## File footprint

* \`packages/control-plane-sdk/src/index.ts\`
`),
    ["packages/control-plane-sdk/src/index.ts"],
  );
  assert.deepEqual(
    extractLinearFootprint(`
## Predicted file footprint

* Hot files: \`.github/workflows/sdk-publish.yml\`
* Overlap note: serialized after another ticket.
`),
    [".github/workflows/sdk-publish.yml"],
  );
});

test("inline footprint labels retain plain paths alongside code spans and prose", () => {
  assert.deepEqual(extractLinearFootprint("**Likely files:** src/api.ts"), ["src/api.ts"]);
  assert.deepEqual(
    extractLinearFootprint(
      "**File footprint:** src/api.ts (new), `src/api.test.ts` and [docs/api.md](https://example.com/docs). Verify with `pnpm test`; N/A for deployment.",
    ),
    ["src/api.test.ts", "src/api.ts", "docs/api.md"],
  );
});

test("extractLinearFootprint accepts heading variants writers actually use", () => {
  for (const heading of [
    "## Likely files/packages/artifacts",
    "## Likely files, packages, and artifacts",
    "### Likely files",
    "## Likely files:",
  ]) {
    assert.deepEqual(
      extractLinearFootprint(`${heading}\n\n- \`src/a.ts\`\n`),
      ["src/a.ts"],
      heading,
    );
  }
});

test("extractLinearFootprint keeps nested sections and ignores fences and prose", () => {
  assert.deepEqual(
    extractLinearFootprint(`
## Likely files

### Backend

- \`api/x.ts\`

### Frontend

- \`web/y.tsx\`

\`\`\`sh
# regenerate
\`\`\`

- N/A for docs, and/or e.g. see https://example.com/page

- \`web/z.tsx\`

## In scope

- \`src/not-footprint.ts\`
`),
    ["api/x.ts", "web/y.tsx", "web/z.tsx"],
  );
});

test("extractLinearFootprint reads links, mixed bullets, and nested fences", () => {
  assert.deepEqual(
    extractLinearFootprint(`
## Likely files

### Likely files

- [src/a.ts](https://github.com/o/r/blob/main/src/a.ts)
- \`src/b.ts\` plus src/c.ts (verify with \`pnpm test\`)
- \`Dockerfile\`

### Frontend

\`\`\`\`md
\`\`\`
\`\`\`\`

- web/d.tsx
`),
    ["src/a.ts", "src/b.ts", "src/c.ts", "Dockerfile", "web/d.tsx"],
  );
});

test("extractLinearFootprint keeps every path in annotated bullets", () => {
  assert.deepEqual(
    extractLinearFootprint(`
## Likely files, packages, or artifacts

- src/a.ts (new)
- Updates packages/api/routes.ts and apps/web/page.tsx.
- Overlap note: serialized after another ticket.

## In scope

- src/not-footprint.ts
`),
    ["src/a.ts", "packages/api/routes.ts", "apps/web/page.tsx"],
  );
});

test("resolveLinearTeam supports key, exact name, and UUID selectors", async () => {
  const observed = [];
  const request = async (input) => {
    observed.push(input);
    return {
      data: {
        teams: {
          nodes: [{ id: "eba9c622-4d28-4db2-93fe-12c43bd218b0", key: "SPL", name: "Splitch" }],
        },
      },
    };
  };

  await resolveLinearTeam(request, "SPL");
  await resolveLinearTeam(request, "Splitch");
  await resolveLinearTeam(request, "eba9c622-4d28-4db2-93fe-12c43bd218b0");

  assert.match(observed[0].query, /key:/);
  assert.match(observed[1].query, /name:/);
  assert.match(observed[2].query, /id:/);
});

test("resolveLinearTeam fails loud instead of returning an empty queue", async () => {
  await assert.rejects(
    resolveLinearTeam(async () => ({ data: { teams: { nodes: [] } } }), "unknown"),
    /was not found/,
  );
});

test("loadLinearSnapshot paginates, derives footprints, and includes direct blockers", async () => {
  const requests = [];
  const request = async (input) => {
    requests.push(input);
    if (input.query.includes("teams(first")) {
      return {
        data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } },
      };
    }
    const secondPage = input.variables.after === "page-2";
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: !secondPage, endCursor: secondPage ? null : "page-2" },
          nodes: secondPage
            ? [issue({ identifier: "SPL-2", state: "Backlog" })]
            : [
                issue({
                  identifier: "SPL-1",
                  description: "## Predicted file footprint\n\n* `apps/api/src/index.ts`",
                  blockedBy: "SPL-2",
                }),
                issue({ identifier: "SPL-3", state: "Backlog" }),
              ],
        },
      },
    };
  };

  const snapshot = await loadLinearSnapshot({ request, selector: "SPL", states: ["Todo"] });

  assert.equal(requests.length, 3);
  assert.equal(snapshot.teamId, "team-id");
  assert.deepEqual(
    snapshot.issues.map((item) => item.issueKey),
    ["SPL-1", "SPL-2"],
  );
  assert.deepEqual(snapshot.activeIssues, []);
  assert.deepEqual(snapshot.candidateIssues, [{ issueKey: "SPL-1" }]);
  assert.deepEqual(snapshot.candidateScope, { routeLabel: null, states: ["Todo"] });
  assert.deepEqual(snapshot.issues[0].footprint, ["apps/api/src/index.ts"]);
});

test("loadLinearSnapshot ignores canceled blockers", async () => {
  const request = async (input) => {
    if (input.query.includes("teams(first")) {
      return {
        data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } },
      };
    }
    if (input.variables?.filter) {
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: batchedLookupNodes(input.variables.filter, {
              "SPL-2": relationsIssue("SPL-2", "canceled"),
            }),
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [issue({ identifier: "SPL-1", blockedBy: "SPL-2", blockerState: "canceled" })],
        },
      },
    };
  };

  const snapshot = await loadLinearSnapshot({ request, selector: "SPL", states: ["Todo"] });

  assert.deepEqual(snapshot.issues[0].blockedBy, []);
});

test("loadLinearSnapshot repoints closed blockers to their open canonical issue in batched hops", async () => {
  const lookups = {
    "SPL-2": relationsIssue("SPL-2", "duplicate", { id: "OTHER-9", type: "started" }),
    "SPL-5": relationsIssue("SPL-5", "canceled", { id: "SPL-8", type: "duplicate" }),
    "SPL-8": relationsIssue("SPL-8", "duplicate", { id: "SPL-3", type: "unstarted" }),
    "SPL-7": relationsIssue("SPL-7", "duplicate", { id: "SPL-9", type: "completed" }),
    "SPL-10": relationsIssue("SPL-10", "canceled", { id: "SPL-11", type: "canceled" }),
    "SPL-11": relationsIssue("SPL-11", "canceled", { id: "SPL-10", type: "canceled" }),
  };
  const relationBatches = [];
  const request = async (input) => {
    if (input.query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    if (input.variables?.filter) {
      relationBatches.push(collectFilterRefs(input.variables.filter));
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: batchedLookupNodes(input.variables.filter, lookups),
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            issue({ identifier: "SPL-1", blockedBy: "SPL-2", blockerState: "duplicate" }),
            issue({ identifier: "SPL-4", blockedBy: "SPL-5", blockerState: "canceled" }),
            issue({ identifier: "SPL-6", blockedBy: "SPL-7", blockerState: "duplicate" }),
            issue({ identifier: "SPL-12", blockedBy: "SPL-10", blockerState: "canceled" }),
            issue({ identifier: "SPL-13", blockedBy: "SPL-2", blockerState: "duplicate" }),
          ],
        },
      },
    };
  };

  const snapshot = await loadLinearSnapshot({ request, selector: "SPL" });
  const blockers = Object.fromEntries(
    snapshot.issues.map((item) => [item.issueKey, item.blockedBy]),
  );

  assert.deepEqual(
    blockers["SPL-1"],
    [{ issueKey: "OTHER-9" }],
    "canonical in another team still blocks",
  );
  assert.deepEqual(
    blockers["SPL-4"],
    [{ issueKey: "SPL-3" }],
    "duplicate chains resolve to the open end",
  );
  assert.deepEqual(blockers["SPL-6"], [], "a completed canonical satisfies the blocker");
  assert.deepEqual(blockers["SPL-12"], [], "a cycle of closed issues has no open work");
  assert.equal(relationBatches.length, 2, "all 6 blockers resolve in 2 batched hop queries");
  assert.equal(
    relationBatches.flat().filter((id) => id === "SPL-2").length,
    1,
    "lookups are deduplicated",
  );
});

test("loadLinearSnapshot fails loud when a closed blocker cannot be looked up", async () => {
  const request = async (input) => {
    if (input.query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    if (input.variables?.filter) {
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [issue({ identifier: "SPL-1", blockedBy: "SPL-2", blockerState: "canceled" })],
        },
      },
    };
  };

  await assert.rejects(loadLinearSnapshot({ request, selector: "SPL" }), /SPL-2 was not found/);
});

test("selectScopedLinearIssues does not silently expand beyond direct blockers", () => {
  const issues = [
    { issueKey: "SPL-1", state: "Todo", blockedBy: [{ issueKey: "SPL-2" }] },
    { issueKey: "SPL-2", state: "Blocked", blockedBy: [{ issueKey: "SPL-3" }] },
    { issueKey: "SPL-3", state: "Blocked", blockedBy: [] },
  ];

  assert.deepEqual(
    selectScopedLinearIssues(issues, ["Todo"]).map((issue) => issue.issueKey),
    ["SPL-1", "SPL-2"],
  );
});

test("linearIssueMatchesRoute accepts exact case-insensitive names and never prefix routes", () => {
  assert.equal(linearIssueMatchesRoute({ labels: "zaks-io/splitch" }, "zaks-io/splitch"), true);
  assert.equal(
    linearIssueMatchesRoute({ labels: { name: "zaks-io/splitch" } }, "zaks-io/splitch"),
    true,
  );
  assert.equal(linearIssueMatchesRoute({ labels: [" ZAKS-IO/SPLITCH "] }, "zaks-io/splitch"), true);
  assert.equal(
    linearIssueMatchesRoute({ labels: [{ name: "zaks-io/splitch" }] }, "zaks-io/splitch"),
    true,
  );
  assert.equal(
    linearIssueMatchesRoute({ labels: ["zaks-io/splitch-other"] }, "zaks-io/splitch"),
    false,
  );
  assert.equal(linearIssueMatchesRoute({ labels: [] }, "zaks-io/splitch"), false);
  assert.equal(linearIssueMatchesRoute({ labels: [] }), true);
});

test("loadLinearSnapshot restricts candidates by route and state while retaining direct blockers", async () => {
  const route = "zaks-io/splitch";
  const request = async ({ query }) => {
    if (query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [
            issue({ identifier: "SPL-1", labels: [route], blockedBy: "SPL-2" }),
            issue({ identifier: "SPL-2", labels: ["zaks-io/other"] }),
            issue({ identifier: "SPL-3", labels: ["zaks-io/other"] }),
            issue({ identifier: "SPL-4", labels: [route], state: "Backlog" }),
            issue({ identifier: "SPL-5" }),
            issue({
              identifier: "SPL-6",
              labels: [route],
              state: "In Progress",
              blockedBy: "SPL-7",
            }),
            issue({ identifier: "SPL-7", labels: [route] }),
          ],
        },
      },
    };
  };
  const snapshot = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    routeLabel: route,
  });
  assert.deepEqual(snapshot.candidateIssues, [{ issueKey: "SPL-1" }, { issueKey: "SPL-7" }]);
  assert.deepEqual(snapshot.candidateScope, { routeLabel: route, states: ["Todo"] });
  assert.deepEqual(snapshot.unroutedIssueIds, ["SPL-5"]);
  // Metadata keeps every observed ticket's state so out-of-scope saved work can settle.
  const todo = { state: "Todo", stateType: "unstarted" };
  assert.deepEqual(snapshot.issueMetadata, [
    { issueKey: "SPL-1", labels: [route], ...todo },
    { issueKey: "SPL-2", labels: ["zaks-io/other"], ...todo },
    { issueKey: "SPL-3", labels: ["zaks-io/other"], ...todo },
    { issueKey: "SPL-4", labels: [route], state: "Backlog", stateType: "backlog" },
    { issueKey: "SPL-5", labels: ["kind-slice", "risk-normal", "ready-for-agent"], ...todo },
    { issueKey: "SPL-6", labels: [route], state: "In Progress", stateType: "started" },
    { issueKey: "SPL-7", labels: [route], ...todo },
  ]);
  assert.deepEqual(
    snapshot.issues.map((item) => item.issueKey),
    ["SPL-1", "SPL-2", "SPL-7"],
  );
  assert.deepEqual(
    snapshot.activeIssues.map((item) => item.issueKey),
    ["SPL-6", "SPL-7"],
  );
});

test("loadLinearSnapshot emits no configured-route candidates when all route labels are missing", async () => {
  const request = async ({ query }) =>
    query.includes("teams(first")
      ? { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } }
      : {
          data: {
            issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
          },
        };
  const snapshot = await loadLinearSnapshot({
    request,
    selector: "SPL",
    routeLabel: "zaks-io/splitch",
  });
  assert.deepEqual(snapshot.candidateIssues, []);
  assert.deepEqual(snapshot.unroutedIssueIds, ["SPL-1"]);
  assert.deepEqual(snapshot.issues, []);
  assert.deepEqual(snapshot.activeIssues, []);
});

test("requested states do not make an otherwise dispatchable direct blocker a candidate", async () => {
  const request = async ({ query }) =>
    query.includes("teams(first")
      ? { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } }
      : {
          data: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: [
                issue({ identifier: "SPL-1", state: "In Progress", blockedBy: "SPL-2" }),
                issue({ identifier: "SPL-2", state: "Todo" }),
              ],
            },
          },
        };
  const snapshot = await loadLinearSnapshot({ request, selector: "SPL", states: ["In Progress"] });
  assert.deepEqual(
    snapshot.issues.map((item) => item.issueKey),
    ["SPL-1", "SPL-2"],
  );
  assert.deepEqual(snapshot.candidateIssues, [{ issueKey: "SPL-1" }]);
  assert.deepEqual(snapshot.unroutedIssueIds, []);
});

test("selectActiveLinearIssues scopes active claims to the repo route label", () => {
  const issues = [
    normalizedIssue({ identifier: "SPL-1", labels: ["zaks-io/splitch"], workerSession: "bc-1" }),
    normalizedIssue({ identifier: "SPL-2", labels: ["zaks-io/other"], workerSession: "bc-2" }),
    normalizedIssue({
      identifier: "SPL-3",
      labels: ["zaks-io/splitch"],
      stateType: "unstarted",
      assignee: "Isaac",
    }),
  ];

  assert.deepEqual(
    selectActiveLinearIssues(issues, "zaks-io/splitch").map((item) => item.issueKey),
    ["SPL-1"],
  );
});

test("selectActiveLinearIssues includes only direct blockers of routed active claims", () => {
  const issues = [
    normalizedIssue({
      identifier: "SPL-1",
      labels: ["zaks-io/splitch"],
      workerSession: "bc-1",
      blockedBy: ["SPL-2"],
    }),
    normalizedIssue({ identifier: "SPL-2", blockedBy: ["SPL-3"] }),
    normalizedIssue({ identifier: "SPL-3" }),
    normalizedIssue({
      identifier: "SPL-4",
      labels: ["zaks-io/other"],
      workerSession: "bc-4",
      blockedBy: ["SPL-5"],
    }),
    normalizedIssue({ identifier: "SPL-5", stateType: "started" }),
    normalizedIssue({ identifier: "SPL-6", state: "Backlog" }),
    normalizedIssue({
      identifier: "SPL-7",
      labels: ["zaks-io/splitch"],
      stateType: "completed",
      workerSession: "bc-7",
      blockedBy: ["SPL-8"],
    }),
    normalizedIssue({ identifier: "SPL-8" }),
  ];

  assert.deepEqual(
    selectActiveLinearIssues(issues, "zaks-io/splitch").map((item) => item.issueKey),
    ["SPL-1", "SPL-2"],
  );
});

test("selectActiveLinearIssues never falls back when a configured route is unused", () => {
  const issues = [
    normalizedIssue({
      identifier: "SPL-1",
      labels: ["kind-slice", "risk-normal"],
      workerSession: "bc-1",
    }),
    normalizedIssue({
      identifier: "SPL-2",
      labels: ["kind-slice", "risk-normal"],
      assignee: "Isaac",
    }),
  ];

  assert.deepEqual(
    selectActiveLinearIssues(issues, "zaks-io/splitch").map((item) => item.issueKey),
    [],
  );
});

test("selectActiveLinearIssues returns no cross-repo claims when only another route is active", () => {
  const issues = [
    normalizedIssue({ identifier: "SPL-1", labels: ["zaks-io/other"], workerSession: "bc-1" }),
  ];

  assert.deepEqual(selectActiveLinearIssues(issues, "zaks-io/splitch"), []);
});

test("selectActiveLinearIssues includes started tracker state for reconciliation", () => {
  const issues = [
    normalizedIssue({ identifier: "SPL-1", stateType: "started" }),
    normalizedIssue({ identifier: "SPL-2", workerSession: "bc-2" }),
  ];

  assert.deepEqual(
    selectActiveLinearIssues(issues).map((item) => item.issueKey),
    ["SPL-1", "SPL-2"],
  );
});

test("false activity signals do not hide later positive signals", () => {
  for (const field of ["delegated", "assignedWorker", "workerSession", "agentSession"]) {
    const target = {
      ...normalizedIssue({ identifier: "SPL-1" }),
      activeClaim: false,
      delegated: false,
      assignedWorker: false,
      workerSession: null,
      agentSession: null,
      [field]: "session-1",
    };
    assert.deepEqual(selectActiveLinearIssues([target]), [target], field);
  }
});

test("loadLinearSnapshot includes active targets with their direct blockers", async () => {
  const request = async ({ query }) => {
    if (query.includes("teams(first")) {
      return {
        data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [
            issue({ identifier: "SPL-1", state: "In Progress", blockedBy: "SPL-2" }),
            issue({ identifier: "SPL-2", state: "Backlog" }),
            issue({ identifier: "SPL-3", state: "Backlog" }),
            issue({ identifier: "SPL-4", state: "Backlog" }),
          ],
        },
      },
    };
  };

  const snapshot = await loadLinearSnapshot({ request, selector: "SPL", states: ["Todo"] });

  assert.deepEqual(
    snapshot.activeIssues.map((item) => item.issueKey),
    ["SPL-1", "SPL-2"],
  );
});

function normalizedIssue({
  identifier,
  labels = [],
  state = "Todo",
  stateType = "unstarted",
  assignee = null,
  workerSession = null,
  blockedBy = [],
}) {
  return {
    issueKey: identifier,
    labels,
    state,
    stateType,
    assignee,
    workerSession,
    blockedBy: blockedBy.map((issueKey) => ({ issueKey })),
  };
}

function issue({
  identifier,
  state = "Todo",
  labels = ["kind-slice", "risk-normal", "ready-for-agent"],
  description = "",
  blockedBy,
  blockerState = "started",
}) {
  return {
    identifier,
    title: identifier,
    description,
    url: `https://linear.example/${identifier}`,
    priority: 0,
    estimate: 1,
    updatedAt: "2026-07-17T00:00:00.000Z",
    state: {
      name: state,
      type: { Todo: "unstarted", Backlog: "backlog", Triage: "triage" }[state] ?? "started",
    },
    labels: { nodes: labels.map((name) => ({ name })) },
    assignee: null,
    inverseRelations: {
      pageInfo: { hasNextPage: false },
      nodes: blockedBy
        ? [{ type: "blocks", issue: { identifier: blockedBy, state: { type: blockerState } } }]
        : [],
    },
  };
}

function relationsIssue(identifier, type, canonical) {
  return {
    identifier,
    state: { type },
    relations: {
      pageInfo: { hasNextPage: false },
      nodes: canonical
        ? [
            {
              type: "duplicate",
              relatedIssue: { identifier: canonical.id, state: { type: canonical.type } },
            },
          ]
        : [],
    },
  };
}

test("default unrouted warnings exclude intake and parked work but requested states remain visible", async () => {
  const request = async ({ query }) =>
    query.includes("teams(first")
      ? { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } }
      : {
          data: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: [
                issue({ identifier: "SPL-1", state: "Todo" }),
                issue({ identifier: "SPL-2", state: "Triage" }),
                issue({ identifier: "SPL-3", state: "Backlog" }),
                issue({ identifier: "SPL-4", state: "In Progress" }),
              ],
            },
          },
        };
  const base = { request, selector: "SPL", routeLabel: "zaks-io/splitch" };
  assert.deepEqual((await loadLinearSnapshot(base)).unroutedIssueIds, ["SPL-1"]);
  assert.deepEqual((await loadLinearSnapshot({ ...base, states: ["Backlog"] })).unroutedIssueIds, [
    "SPL-3",
  ]);
});

test("referenced UUID lookup preserves aliases and risk metadata without expanding dispatch scope", async () => {
  const uuid = "11111111-2222-4333-8444-555555555555";
  const observed = [];
  const catalog = {
    [uuid]: { ...issue({ identifier: "SPL-9", labels: ["risk-schema"] }), id: uuid },
  };
  const request = async (input) => {
    observed.push(input);
    if (input.query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    }
    if (input.variables?.filter) {
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: batchedLookupNodes(input.variables.filter, catalog),
          },
        },
      };
    }
    return {
      data: {
        issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
      },
    };
  };
  const output = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    issueRefs: [{ issueUuid: uuid }, { issueUuid: uuid }, { issueKey: "SPL-9" }],
  });
  assert.deepEqual(output.candidateIssues, [{ issueKey: "SPL-1" }]);
  assert.deepEqual(
    output.issues.map((item) => item.issueKey),
    ["SPL-1", "SPL-9"],
  );
  assert.deepEqual(output.activeIssues, []);
  assert.deepEqual(output.issueMetadata.at(-1), {
    issueKey: "SPL-9",
    issueUuid: uuid,
    labels: ["risk-schema"],
    state: "Todo",
    stateType: "unstarted",
  });
  assert.equal(observed.filter(({ variables }) => Boolean(variables?.filter)).length, 1);
});

for (const blockerState of ["started", "canceled"]) {
  test(`referenced tickets retain complete bodies and ${blockerState} blocker evidence`, async () => {
    const description = `## Outcome\nFixed\n## In scope\nFix\n## Out of scope\nOthers\n## Acceptance criteria\nWorks\n## Checks\npnpm test\n## Likely files\n- api/search.ts\n## Dependencies\nOTHER-2`;
    const raw = issue({ identifier: "OTHER-1", description, blockedBy: "OTHER-2", blockerState });
    const request = async ({ query, variables }) => {
      if (query.includes("teams(first"))
        return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
      if (!variables?.filter)
        return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      if (query.includes("relations(first: 50)")) {
        return {
          data: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: batchedLookupNodes(variables.filter, {
                "OTHER-2": relationsIssue("OTHER-2", "canceled", {
                  id: "OTHER-3",
                  type: "started",
                }),
              }),
            },
          },
        };
      }
      assert.match(query, /\bdescription\b/);
      assert.match(query, /inverseRelations\(first: 250\)/);
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: batchedLookupNodes(variables.filter, { "OTHER-1": raw }),
          },
        },
      };
    };
    const snapshot = await loadLinearSnapshot({
      request,
      selector: "SPL",
      issueRefs: [{ issueKey: "OTHER-1" }],
    });
    assert.deepEqual(snapshot.issues[0].missingSections, []);
    assert.deepEqual(snapshot.issues[0].footprint, ["api/search.ts"]);
    assert.deepEqual(snapshot.issues[0].blockedBy, [
      { issueKey: blockerState === "canceled" ? "OTHER-3" : "OTHER-2" },
    ]);
  });
}

test("typed tracker dependencies carry both identifiers from provider relations", async () => {
  const parentUuid = "11111111-2222-4333-8444-555555555555";
  const blockerUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const raw = { ...issue({ identifier: "SPL-1", blockedBy: "SPL-2" }), id: parentUuid };
  raw.inverseRelations.nodes[0].issue.id = blockerUuid;
  const request = async ({ query }) =>
    query.includes("teams(first")
      ? { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } }
      : { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [raw] } } };
  const output = await loadLinearSnapshot({ request, selector: "SPL" });
  assert.deepEqual(output.candidateIssues, [{ issueKey: "SPL-1", issueUuid: parentUuid }]);
  assert.deepEqual(output.issues[0].blockedBy, [{ issueKey: "SPL-2", issueUuid: blockerUuid }]);
  assert.equal("id" in output.issues[0], false);
  assert.equal("identifier" in output.issues[0], false);
});

test("referenced lookup diagnoses missing issues and rejects conflicting pairs or over-budget requests", async () => {
  const uuid = "11111111-2222-4333-8444-555555555555";
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (variables?.filter) {
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [{ ...issue({ identifier: "SPL-1" }), id: uuid }],
        },
      },
    };
  };
  const base = { request, selector: "SPL" };
  const missing = await loadLinearSnapshot({ ...base, issueRefs: [{ issueKey: "SPL-2" }] });
  assert.deepEqual(missing.identityDiagnostics, [
    {
      code: "REFERENCED_ISSUE_NOT_FOUND",
      path: "issueRefs/0",
      issueKey: "SPL-2",
      blockingStarts: true,
    },
  ]);
  assert.equal(
    missing.issueMetadata.some((issue) => issue.issueKey === "SPL-2"),
    false,
  );
  await assert.rejects(
    loadLinearSnapshot({ ...base, issueRefs: [{ issueUuid: uuid, issueKey: "SPL-2" }] }),
    /identity conflicts/,
  );
  await assert.rejects(
    loadLinearSnapshot({
      ...base,
      issueRefs: [{ issueUuid: uuid }, { issueUuid: uuid, issueKey: "SPL-2" }],
    }),
    /identity conflicts/,
  );
  await assert.rejects(
    loadLinearSnapshot({
      ...base,
      issueRefs: Array.from({ length: 52 }, (_, index) => ({ issueKey: `SPL-${index + 1}` })),
    }),
    /exceeds 50/,
  );
  await assert.rejects(
    loadLinearSnapshot({ ...base, issueRefs: [{ issueId: uuid }] }),
    /typed issueKey/,
  );
});

test("missing referenced lookup is cached and reports each deterministic source path", async () => {
  const observed = [];
  const request = async (input) => {
    observed.push(input);
    if (input.query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (input.variables?.filter) {
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    }
    return {
      data: {
        issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
      },
    };
  };
  const output = await loadLinearSnapshot({
    request,
    selector: "SPL",
    issueRefs: [{ issueKey: "SPL-2" }, { issueKey: "SPL-2" }, { issueKey: "SPL-2" }],
    issueRefPaths: ["state/scopeIssues/0", "state/tickets/0/blockedBy/0", "state/scopeIssues/0"],
  });
  assert.deepEqual(output.identityDiagnostics, [
    {
      code: "REFERENCED_ISSUE_NOT_FOUND",
      path: "state/scopeIssues/0",
      issueKey: "SPL-2",
      blockingStarts: true,
    },
    {
      code: "REFERENCED_ISSUE_NOT_FOUND",
      path: "state/tickets/0/blockedBy/0",
      issueKey: "SPL-2",
      blockingStarts: true,
    },
  ]);
  assert.equal(observed.filter(({ variables }) => Boolean(variables?.filter)).length, 1);
  assert.deepEqual(output.candidateIssues, [{ issueKey: "SPL-1" }]);
});

test("a dual-field reference fetches the missing alias for a key-only tracker record", async () => {
  const uuid = "11111111-2222-4333-8444-555555555555";
  const requests = [];
  const request = async (input) => {
    requests.push(input);
    if (input.query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (input.variables?.filter) {
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: [{ ...issue({ identifier: "SPL-1" }), id: uuid }],
          },
        },
      };
    }
    return {
      data: {
        issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
      },
    };
  };
  const output = await loadLinearSnapshot({
    request,
    selector: "SPL",
    issueRefs: [{ issueKey: "SPL-1", issueUuid: uuid }],
  });
  assert.deepEqual(output.identityDiagnostics, []);
  assert.ok(
    output.issueMetadata.some((item) => item.issueUuid === uuid && item.issueKey === "SPL-1"),
  );
  assert.deepEqual(output.candidateIssues, [{ issueKey: "SPL-1" }]);
  assert.equal(requests.filter(({ variables }) => Boolean(variables?.filter)).length, 1);
});

test("malformed referenced lookup responses are provider failures rather than missing records", async () => {
  for (const response of [
    { data: {} },
    undefined,
    { data: { issues: false } },
    { data: { issues: { nodes: [null] } } },
  ]) {
    const request = async ({ query, variables }) => {
      if (query.includes("teams(first"))
        return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
      if (variables?.filter) return response;
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    };
    await assert.rejects(
      loadLinearSnapshot({
        request,
        selector: "SPL",
        issueRefs: [{ issueKey: "SPL-2" }],
        issueRefPaths: ["state/scopeIssues/0"],
      }),
      /state\/scopeIssues\/0:.*(?:no issues? field|malformed issue record)/,
    );
  }
});

test("referenced request failures name their source path and redact provider text", async () => {
  const privateMarker = "provider-private-response-marker";
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (variables?.filter) throw new Error(privateMarker);
    return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
  };
  await assert.rejects(
    loadLinearSnapshot({
      request,
      selector: "SPL",
      issueRefs: [{ issueKey: "SPL-2" }],
      issueRefPaths: ["--state/workers/1"],
    }),
    (error) => {
      assert.match(error.message, /--state\/workers\/1: referenced Linear issue lookup failed/);
      assert.match(error.message, /tracker connection or access/);
      assert.equal(error.message.includes(privateMarker), false);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test("a saved candidate finished outside the route settles through real collection", async () => {
  const route = "example/app";
  const done = {
    ...issue({ identifier: "EXA-1", labels: ["kind-slice", "risk-normal"] }),
    state: { name: "Done", type: "completed" },
  };
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "EXA", name: "Example" }] } } };
    if (variables?.filter)
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [done] } } };
    return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
  };
  const linear = await loadLinearSnapshot({
    request,
    selector: "EXA",
    routeLabel: route,
    issueRefs: [{ issueKey: "EXA-1" }],
    issueRefPaths: ["--state/startableTickets/0"],
  });
  assert.deepEqual(linear.issues, []);
  for (const scopeIssues of [undefined, [{ issueKey: "EXA-1" }]]) {
    const plan = planTick({
      snapshot: { v: 3, repo: route, prs: [], linear },
      config: { readyState: "Todo", mergeAuthority: "human" },
      state: {
        v: 3,
        repo: route,
        ...(scopeIssues ? { scopeIssues } : {}),
        startableTickets: [{ issueKey: "EXA-1", labels: [route], footprint: ["src/a.ts"] }],
      },
    });
    assert.deepEqual(plan.actions, [], `explicit scope: ${Boolean(scopeIssues)}`);
    assert.deepEqual(plan.holds, []);
    assert.notEqual(plan.wake.state, "blocked");
  }
});

test("loadReferencedIssues batches mixed UUIDs and cross-team keys into one GraphQL query", async () => {
  const uuid1 = "11111111-2222-4333-8444-555555555555";
  const uuid2 = "22222222-3333-4444-8555-666666666666";
  const catalog = {
    [uuid1]: { ...issue({ identifier: "SPL-9" }), id: uuid1 },
    [uuid2]: { ...issue({ identifier: "OTHER-4" }), id: uuid2 },
    "OTHER-5": issue({ identifier: "OTHER-5" }),
    "THIRD-1": issue({ identifier: "THIRD-1" }),
  };
  const batchedCalls = [];
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (variables?.filter) {
      batchedCalls.push(variables.filter);
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: batchedLookupNodes(variables.filter, catalog),
          },
        },
      };
    }
    return {
      data: {
        issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
      },
    };
  };

  const output = await loadLinearSnapshot({
    request,
    selector: "SPL",
    issueRefs: [
      { issueUuid: uuid1 },
      { issueUuid: uuid2 },
      { issueKey: "OTHER-5" },
      { issueKey: "THIRD-1" },
      { issueKey: "THIRD-99" },
    ],
  });

  assert.equal(batchedCalls.length, 1, "all referenced issues resolve in one batched query");
  assert.deepEqual(output.issues.map((item) => item.issueKey).sort(), [
    "OTHER-4",
    "OTHER-5",
    "SPL-1",
    "SPL-9",
    "THIRD-1",
  ]);
  assert.deepEqual(output.identityDiagnostics, [
    {
      code: "REFERENCED_ISSUE_NOT_FOUND",
      path: "issueRefs/4",
      issueKey: "THIRD-99",
      blockingStarts: true,
    },
  ]);
});

test("resolveClosedBlockers skips out-of-scope team issues while resolving scoped, active, and direct blockers", async () => {
  const route = "zaks-io/splitch";
  const relationCalls = [];
  const lookups = {
    "SPL-10": relationsIssue("SPL-10", "duplicate", { id: "SPL-11", type: "started" }),
    "SPL-20": relationsIssue("SPL-20", "canceled", { id: "SPL-21", type: "unstarted" }),
    "SPL-30": relationsIssue("SPL-30", "canceled", { id: "SPL-31", type: "started" }),
  };
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (variables?.filter) {
      relationCalls.push(collectFilterRefs(variables.filter));
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: batchedLookupNodes(variables.filter, lookups),
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [
            issue({
              identifier: "SPL-1",
              state: "Todo",
              labels: [route],
              blockedBy: "SPL-10",
              blockerState: "duplicate",
            }),
            issue({
              identifier: "SPL-2",
              state: "In Progress",
              labels: [route],
              blockedBy: "SPL-3",
              blockerState: "unstarted",
            }),
            issue({
              identifier: "SPL-3",
              state: "Backlog",
              labels: ["zaks-io/other"],
              blockedBy: "SPL-20",
              blockerState: "canceled",
            }),
            // Completely out-of-scope: wrong route + Backlog + not a direct blocker.
            issue({
              identifier: "SPL-99",
              state: "Backlog",
              labels: ["zaks-io/other"],
              blockedBy: "SPL-30",
              blockerState: "canceled",
            }),
          ],
        },
      },
    };
  };

  const output = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    routeLabel: route,
  });

  const queriedIds = relationCalls.flat();
  assert.ok(queriedIds.includes("SPL-10"), "candidate closed blocker is resolved");
  assert.ok(queriedIds.includes("SPL-20"), "direct blocker of active issue is resolved");
  assert.equal(queriedIds.includes("SPL-30"), false, "out-of-scope closed blocker is skipped");
  assert.deepEqual(output.issues.find((item) => item.issueKey === "SPL-1").blockedBy, [
    { issueKey: "SPL-11" },
  ]);
  assert.deepEqual(output.activeIssues.find((item) => item.issueKey === "SPL-3").blockedBy, [
    { issueKey: "SPL-21" },
  ]);
});

test("incremental disk cache reuses team and open issues, merges delta updates, patches blockers, and handles TTL/corrupt/symlink safely", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-linear-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, "cache.json");
  const endpoint = "http://127.0.0.1:8766/linear-api";

  let clockMs = Date.parse("2026-12-11T12:00:00.000Z");
  let deltaNodes = [];
  let crossTeamState = "started";
  const log = [];

  const doneRef = {
    ...issue({ identifier: "SPL-50", state: "Done" }),
    id: "55555555-5555-4555-8555-555555555550",
    team: { id: "team-id" },
    state: { name: "Done", type: "completed" },
    updatedAt: "2026-12-11T11:00:00.000Z",
  };
  const openFull = [
    {
      ...issue({
        identifier: "SPL-1",
        state: "Todo",
        description: "## Likely files\n- src/old.ts",
        blockedBy: "SPL-2",
        blockerState: "started",
      }),
      id: "11111111-1111-4111-8111-111111111111",
      updatedAt: "2026-12-11T11:50:00.000Z",
      inverseRelations: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            type: "blocks",
            issue: {
              id: "22222222-2222-4222-8222-222222222222",
              identifier: "SPL-2",
              state: { type: "started" },
            },
          },
          {
            type: "blocks",
            issue: {
              id: "99999999-9999-4999-8999-999999999999",
              identifier: "OTHER-9",
              state: { type: "started" },
            },
          },
        ],
      },
    },
    {
      ...issue({ identifier: "SPL-2", state: "In Progress" }),
      id: "22222222-2222-4222-8222-222222222222",
      updatedAt: "2026-12-11T11:55:00.000Z",
    },
  ];

  const request = async ({ query, variables }) => {
    if (query.includes("teams(first")) {
      log.push("teams");
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    if (variables?.updatedAfter) {
      log.push(`delta:${variables.updatedAfter}`);
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: deltaNodes } } };
    }
    if (variables?.filter) {
      const refs = collectFilterRefs(variables.filter);
      log.push(`batch:${refs.join(",")}`);
      if (query.includes("trashed") && !query.includes("description")) {
        return {
          data: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "99999999-9999-4999-8999-999999999999",
                  identifier: "OTHER-9",
                  trashed: false,
                  state: { type: crossTeamState },
                },
              ],
            },
          },
        };
      }
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: batchedLookupNodes(variables.filter, { "SPL-50": doneRef }),
          },
        },
      };
    }
    log.push("full");
    return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: openFull } } };
  };

  // Tick 1: cold cache runs team + full open scan + 1 referenced batch for SPL-50.
  const tick1 = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    issueRefs: [{ issueKey: "SPL-50" }],
    cacheFile,
    endpoint,
    now: () => clockMs,
  });
  assert.deepEqual(log, ["teams", "full", "batch:SPL-50"]);
  assert.deepEqual(
    tick1.issues.find((i) => i.issueKey === "SPL-1").blockedBy.map((b) => b.issueKey),
    ["SPL-2", "OTHER-9"],
  );

  // Tick 2 (2 min later): SPL-2 completes in delta; OTHER-9 completes cross-team; SPL-50 hits terminal cache!
  log.length = 0;
  clockMs = Date.parse("2026-12-11T12:02:00.000Z");
  crossTeamState = "completed";
  deltaNodes = [
    {
      ...openFull[1],
      state: { name: "Done", type: "completed" },
      updatedAt: "2026-12-11T12:01:00.000Z",
    },
  ];
  const tick2 = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    issueRefs: [{ issueKey: "SPL-50" }],
    cacheFile,
    endpoint,
    now: () => clockMs,
  });
  assert.equal(log[0], "delta:2026-12-11T11:59:00.000Z");
  assert.equal(log.includes("teams"), false, "team lookup is cached");
  assert.equal(log.includes("full"), false, "full scan is skipped on warm cache");
  assert.equal(
    log.some((entry) => entry.includes("SPL-50")),
    false,
    "same-team terminal ref hits cache",
  );
  assert.deepEqual(
    tick2.issues.find((i) => i.issueKey === "SPL-1").blockedBy,
    [],
    "both same-team delta completion and cross-team refresh unblock SPL-1 immediately",
  );

  // Tick 3 (4 min later): SPL-50 reopens to Todo via delta, and OTHER-9 reopens cross-team!
  log.length = 0;
  clockMs = Date.parse("2026-12-11T12:04:00.000Z");
  crossTeamState = "started";
  deltaNodes = [
    {
      ...doneRef,
      state: { name: "Todo", type: "unstarted" },
      updatedAt: "2026-12-11T12:03:00.000Z",
    },
  ];
  const tick3 = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    issueRefs: [{ issueKey: "SPL-50" }],
    cacheFile,
    endpoint,
    now: () => clockMs,
  });
  assert.deepEqual(
    log,
    ["delta:2026-12-11T12:01:00.000Z", "batch:99999999-9999-4999-8999-999999999999,OTHER-9"],
    "delta tick runs 1 team delta plus 1 batched cross-team blocker check (even for previously completed cross-team blockers)",
  );
  assert.ok(
    tick3.issues.some((item) => item.issueKey === "SPL-50" && item.state === "Todo"),
    "reopened terminal issue returns to open issues via delta",
  );
  assert.deepEqual(
    tick3.issues.find((item) => item.issueKey === "SPL-1").blockedBy,
    [{ issueUuid: "99999999-9999-4999-8999-999999999999", issueKey: "OTHER-9" }],
    "reopened cross-team blocker immediately blocks SPL-1 on the next cached tick",
  );

  // Tick 4 (20 min later): full refresh TTL expires, but team remains cached (< 24h).
  log.length = 0;
  clockMs = Date.parse("2026-12-11T12:20:00.000Z");
  await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    cacheFile,
    endpoint,
    now: () => clockMs,
  });
  assert.deepEqual(
    log,
    ["full"],
    "expired full-refresh TTL re-scans open issues without re-resolving team",
  );

  // Corrupt cache falls back cleanly to cold full refresh.
  log.length = 0;
  writeFileSync(cacheFile, "{not valid json", "utf8");
  await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    cacheFile,
    endpoint,
    now: () => clockMs,
  });
  assert.deepEqual(log, ["teams", "full"]);

  // Symlink cache target is refused on write.
  const symlinkPath = path.join(dir, "symlink-cache.json");
  const target = path.join(dir, "victim.json");
  writeFileSync(target, "keep", "utf8");
  symlinkSync(target, symlinkPath);
  await assert.rejects(
    loadLinearSnapshot({
      request,
      selector: "SPL",
      states: ["Todo"],
      cacheFile: symlinkPath,
      endpoint,
      now: () => clockMs,
    }),
    /non-regular file/,
  );
  assert.equal(readFileSync(target, "utf8"), "keep");
});

test("bodiesDir writes Markdown sidecar files for scoped/active/referenced issues and attaches bodyFile", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-bodies-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bodiesDir = path.join(dir, "bodies");
  const route = "zaks-io/splitch";
  const request = async ({ query, variables }) => {
    if (query.includes("teams(first"))
      return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
    if (variables?.filter) {
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                ...issue({
                  identifier: "SPL-99",
                  state: "Done",
                  description: "## Outcome\nReferenced body",
                }),
                id: "99999999-9999-4999-8999-999999999999",
                state: { name: "Done", type: "completed" },
              },
            ],
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              ...issue({
                identifier: "SPL-1",
                state: "Todo",
                labels: [route, "kind-slice"],
                description: "## Outcome\nScoped body",
              }),
              id: "11111111-1111-4111-8111-111111111111",
            },
            {
              ...issue({
                identifier: "SPL-2",
                state: "Backlog",
                labels: ["zaks-io/other"],
                description: "## Outcome\nUnrelated repo body",
              }),
              id: "22222222-2222-4222-8222-222222222222",
            },
          ],
        },
      },
    };
  };

  const snapshot = await loadLinearSnapshot({
    request,
    selector: "SPL",
    states: ["Todo"],
    routeLabel: route,
    issueRefs: [{ issueKey: "SPL-99" }],
    bodiesDir,
  });

  assert.equal(snapshot.bodiesDir, bodiesDir);
  const scoped = snapshot.issues.find((item) => item.issueKey === "SPL-1");
  assert.equal(scoped.bodyFile, path.join(bodiesDir, "SPL-1.md"));
  const body1 = readFileSync(scoped.bodyFile, "utf8");
  assert.match(body1, /issueKey: "SPL-1"/);
  assert.match(body1, /## Outcome\nScoped body/);

  const refMeta = snapshot.issueMetadata.find((item) => item.issueKey === "SPL-99");
  assert.equal(refMeta.bodyFile, path.join(bodiesDir, "SPL-99.md"));
  assert.match(readFileSync(refMeta.bodyFile, "utf8"), /Referenced body/);

  const unrelatedMeta = snapshot.issueMetadata.find((item) => item.issueKey === "SPL-2");
  assert.equal("bodyFile" in unrelatedMeta, false, "unrelated issues do not write sidecar bodies");
});

test("cache isolates credentials, invalidates duplicate chains when canonical reopens, and does not advance cursor past sync start", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-cache-edge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, "shared.json");
  const endpoint = "https://api.linear.app/graphql";

  // 1. Credential scope mismatch refuses cached workspace issues even on the same cacheFile.
  const calls = [];
  let workspace = "ws-a";
  const credRequest = async ({ query, variables }) => {
    if (query.includes("teams(first")) {
      calls.push(`teams:${workspace}`);
      return {
        data: { teams: { nodes: [{ id: `team-${workspace}`, key: "ENG", name: workspace }] } },
      };
    }
    if (variables?.updatedAfter) {
      calls.push(`delta:${workspace}`);
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    }
    calls.push(`full:${workspace}`);
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [issue({ identifier: "ENG-1", state: "Todo", description: workspace })],
        },
      },
    };
  };
  const wsA = await loadLinearSnapshot({
    request: credRequest,
    selector: "ENG",
    cacheFile,
    endpoint,
    credentialScope: "key:aaaa",
    now: () => Date.parse("2026-12-11T12:00:00.000Z"),
  });
  assert.equal(wsA.teamId, "team-ws-a");
  workspace = "ws-b";
  const wsB = await loadLinearSnapshot({
    request: credRequest,
    selector: "ENG",
    cacheFile,
    endpoint,
    credentialScope: "key:bbbb",
    now: () => Date.parse("2026-12-11T12:01:00.000Z"),
  });
  assert.equal(wsB.teamId, "team-ws-b");
  assert.deepEqual(calls, ["teams:ws-a", "full:ws-a", "teams:ws-b", "full:ws-b"]);

  // 2. Duplicate chain cache invalidates when the same-team canonical issue reopens.
  const dupCacheFile = path.join(dir, "dup.json");
  let canonicalType = "completed";
  let dupDelta = [];
  const dupLog = [];
  const dupRequest = async ({ query, variables }) => {
    if (query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    if (variables?.updatedAfter) {
      dupLog.push(`delta:${variables.updatedAfter}`);
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: dupDelta } } };
    }
    if (variables?.filter) {
      dupLog.push(`relations:${collectFilterRefs(variables.filter).join(",")}`);
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: "55555555-5555-4555-8555-555555555555",
                identifier: "SPL-5",
                team: { id: "team-id" },
                state: { type: "duplicate" },
                relations: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      type: "duplicate",
                      relatedIssue: {
                        id: "33333333-3333-4333-8333-333333333333",
                        identifier: "SPL-3",
                        team: { id: "team-id" },
                        state: { type: canonicalType },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              ...issue({
                identifier: "SPL-1",
                state: "Todo",
                blockedBy: "SPL-5",
                blockerState: "duplicate",
              }),
              id: "11111111-1111-4111-8111-111111111111",
            },
          ],
        },
      },
    };
  };
  const d1 = await loadLinearSnapshot({
    request: dupRequest,
    selector: "SPL",
    states: ["Todo"],
    cacheFile: dupCacheFile,
    endpoint,
    now: () => Date.parse("2026-12-11T12:00:00.000Z"),
  });
  assert.deepEqual(d1.issues[0].blockedBy, []);
  // Steady tick with empty delta reuses cached same-team blockerRelations (0 relation lookups).
  dupLog.length = 0;
  const d2 = await loadLinearSnapshot({
    request: dupRequest,
    selector: "SPL",
    states: ["Todo"],
    cacheFile: dupCacheFile,
    endpoint,
    now: () => Date.parse("2026-12-11T12:01:00.000Z"),
  });
  assert.deepEqual(dupLog, ["delta:2026-12-11T11:59:00.000Z"]);
  assert.deepEqual(d2.issues[0].blockedBy, []);
  // Canonical SPL-3 reopens in delta -> SPL-5's cached relation is invalidated and re-fetched!
  dupLog.length = 0;
  canonicalType = "started";
  dupDelta = [
    {
      ...issue({ identifier: "SPL-3", state: "In Progress" }),
      id: "33333333-3333-4333-8333-333333333333",
      state: { name: "In Progress", type: "started" },
      updatedAt: "2026-12-11T12:01:30.000Z",
    },
  ];
  const d3 = await loadLinearSnapshot({
    request: dupRequest,
    selector: "SPL",
    states: ["Todo"],
    cacheFile: dupCacheFile,
    endpoint,
    now: () => Date.parse("2026-12-11T12:02:00.000Z"),
  });
  assert.ok(dupLog.some((entry) => entry.startsWith("relations:")));
  assert.deepEqual(d3.issues.find((i) => i.issueKey === "SPL-1").blockedBy, [
    { issueUuid: "33333333-3333-4333-8333-333333333333", issueKey: "SPL-3" },
  ]);

  // 3. Pagination write newer than syncStartedMs never advances cursor past syncStartedMs - 60s.
  const pageCacheFile = path.join(dir, "page.json");
  let observedUpdatedAfter = null;
  const pageRequest = async ({ query, variables }) => {
    if (query.includes("teams(first")) {
      return { data: { teams: { nodes: [{ id: "team-id", key: "SPL", name: "Splitch" }] } } };
    }
    if (variables?.updatedAfter) {
      observedUpdatedAfter = variables.updatedAfter;
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                ...issue({ identifier: "SPL-1", state: "Done" }),
                state: { name: "Done", type: "completed" },
                updatedAt: "2026-12-11T12:00:02.000Z",
              },
            ],
          },
        },
      };
    }
    if (!variables?.after) {
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "p2" },
            nodes: [
              {
                ...issue({ identifier: "SPL-1", state: "Todo" }),
                updatedAt: "2026-12-11T11:00:00.000Z",
              },
            ],
          },
        },
      };
    }
    return {
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            // Written AFTER syncStartedMs (12:00:00) while paginating!
            {
              ...issue({ identifier: "SPL-2", state: "Todo" }),
              updatedAt: "2026-12-11T12:00:05.000Z",
            },
          ],
        },
      },
    };
  };
  await loadLinearSnapshot({
    request: pageRequest,
    selector: "SPL",
    states: ["Todo"],
    cacheFile: pageCacheFile,
    endpoint,
    now: () => Date.parse("2026-12-11T12:00:00.000Z"),
  });
  const afterDelta = await loadLinearSnapshot({
    request: pageRequest,
    selector: "SPL",
    states: ["Todo"],
    cacheFile: pageCacheFile,
    endpoint,
    now: () => Date.parse("2026-12-11T12:00:30.000Z"),
  });
  assert.equal(observedUpdatedAfter, "2026-12-11T11:59:00.000Z");
  assert.deepEqual(
    afterDelta.issues.map((item) => item.issueKey),
    ["SPL-2"],
    "SPL-1 completion at 12:00:02 during pagination was not skipped",
  );
});

test("hardening: identityless batch nodes, renamed blocker UUID lookup, invalid cache maps, repeated cursors, redacted blocker refresh errors, and nonfatal cache write I/O", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-hardening-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const endpoint = "http://127.0.0.1:8766/linear-api";

  // 1. Identityless batch node `{}` and missing pagination cursor both fail with errorPrefix.
  for (const response of [
    { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [{}] } } },
    { data: { issues: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } },
  ]) {
    const request = async ({ query, variables }) => {
      if (query.includes("teams(first"))
        return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
      if (variables?.filter) return response;
      return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    };
    await assert.rejects(
      loadLinearSnapshot({
        request,
        selector: "SPL",
        issueRefs: [{ issueKey: "SPL-2" }],
        issueRefPaths: ["--state/scopeIssues/0"],
      }),
      /--state\/scopeIssues\/0:/,
    );
  }

  // 2. Repeated pagination cursor aborts instead of looping infinitely.
  await assert.rejects(
    loadLinearSnapshot({
      request: async ({ query }) =>
        query.includes("teams(first")
          ? { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } }
          : {
              data: { issues: { pageInfo: { hasNextPage: true, endCursor: "stuck" }, nodes: [] } },
            },
      selector: "SPL",
    }),
    /repeated pagination cursor/,
  );

  // 3. Blocker found by UUID after moving to another team key (SPL-12 -> ENG-7) resolves cleanly.
  const movedUuid = "11111111-2222-4333-8444-555555555555";
  const movedResult = await loadLinearSnapshot({
    request: async ({ query, variables }) => {
      if (query.includes("teams(first"))
        return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
      if (variables?.filter) {
        return {
          data: {
            issues: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: movedUuid,
                  identifier: "ENG-7",
                  team: { id: "other-team" },
                  state: { type: "duplicate" },
                  relations: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        type: "duplicate",
                        relatedIssue: {
                          id: "22222222-3333-4444-8555-666666666666",
                          identifier: "ENG-9",
                          team: { id: "other-team" },
                          state: { type: "started" },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        };
      }
      return {
        data: {
          issues: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                ...issue({ identifier: "SPL-1", state: "Todo" }),
                inverseRelations: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      type: "blocks",
                      issue: { id: movedUuid, identifier: "SPL-12", state: { type: "duplicate" } },
                    },
                  ],
                },
              },
            ],
          },
        },
      };
    },
    selector: "SPL",
  });
  assert.deepEqual(movedResult.issues[0].blockedBy, [
    { issueUuid: "22222222-3333-4444-8555-666666666666", issueKey: "ENG-9" },
  ]);

  // 4. Invalid cache map (`openIssues: []`) is treated as a cache miss and runs full scan.
  const badMapCache = path.join(dir, "bad-map.json");
  writeFileSync(
    badMapCache,
    JSON.stringify({
      v: 1,
      endpoint,
      credentialScope: "",
      selector: "SPL",
      team: { id: "team", key: "SPL", name: "Splitch" },
      fullSyncAt: "2026-12-11T12:00:00.000Z",
      lastSyncAt: "2026-12-11T11:59:00.000Z",
      openIssues: [],
    }),
  );
  let ranFull = false;
  const recovered = await loadLinearSnapshot({
    request: async ({ query, variables }) => {
      if (query.includes("teams(first"))
        return { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } };
      if (!variables?.updatedAfter) ranFull = true;
      return {
        data: {
          issues: { pageInfo: { hasNextPage: false }, nodes: [issue({ identifier: "SPL-1" })] },
        },
      };
    },
    selector: "SPL",
    cacheFile: badMapCache,
    endpoint,
    now: () => Date.parse("2026-12-11T12:01:00.000Z"),
  });
  assert.equal(ranFull, true);
  assert.deepEqual(
    recovered.issues.map((i) => i.issueKey),
    ["SPL-1"],
  );

  // 5. Cross-team blocker refresh errors redact provider response text.
  const crossCache = path.join(dir, "cross.json");
  const secretMarker = "secret-provider-response-text";
  const crossIssue = {
    ...issue({ identifier: "SPL-1", state: "Todo" }),
    inverseRelations: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          type: "blocks",
          issue: { id: movedUuid, identifier: "OTHER-9", state: { type: "started" } },
        },
      ],
    },
  };
  await loadLinearSnapshot({
    request: async ({ query }) =>
      query.includes("teams(first")
        ? { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } }
        : { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [crossIssue] } } },
    selector: "SPL",
    cacheFile: crossCache,
    endpoint,
    now: () => Date.parse("2026-12-11T12:00:00.000Z"),
  });
  await assert.rejects(
    loadLinearSnapshot({
      request: async ({ variables }) => {
        if (variables?.filter) throw new Error(secretMarker);
        return { data: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      },
      selector: "SPL",
      cacheFile: crossCache,
      endpoint,
      now: () => Date.parse("2026-12-11T12:01:00.000Z"),
    }),
    (error) => {
      assert.match(error.message, /cross-team blocker refresh/);
      assert.equal(error.message.includes(secretMarker), false);
      return true;
    },
  );

  // 6. Optional cache persistence failure (read-only directory) does not fail snapshot collection.
  const roDir = path.join(dir, "readonly");
  mkdirSync(roDir);
  chmodSync(roDir, 0o555);
  try {
    const nonfatal = await loadLinearSnapshot({
      request: async ({ query }) =>
        query.includes("teams(first")
          ? { data: { teams: { nodes: [{ id: "team", key: "SPL", name: "Splitch" }] } } }
          : {
              data: {
                issues: {
                  pageInfo: { hasNextPage: false },
                  nodes: [issue({ identifier: "SPL-1" })],
                },
              },
            },
      selector: "SPL",
      cacheFile: path.join(roDir, "cache.json"),
      endpoint,
    });
    assert.deepEqual(
      nonfatal.issues.map((i) => i.issueKey),
      ["SPL-1"],
    );
  } finally {
    chmodSync(roDir, 0o755);
  }
});
