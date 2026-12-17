import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url)));
export const runGit = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
export const put = (dir, file, text) => {
  const target = join(dir, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
};
export const commit = (cwd, subject) => {
  runGit(cwd, "add", "-A");
  runGit(cwd, "commit", "-m", subject);
};
function identity(dir) {
  runGit(dir, "config", "user.name", "Fixture");
  runGit(dir, "config", "user.email", "fixture@example.invalid");
}

export function stubPulls(bin, nodes) {
  const response = [
    {
      data: {
        repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } },
      },
    },
  ];
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
cat <<'JSON'
${JSON.stringify(response)}
JSON
`,
    { mode: 0o755 },
  );
}

export function ticketClient(repo, issue) {
  put(
    repo,
    ".agents/skills/ziw-orchestrate/scripts/linear-graphql.mjs",
    `
export const hasLinearCredential = () => true;
export const linearGraphqlRequest = async ({variables}) => {
  const issue = ${JSON.stringify(issue)};
  if (variables.id !== issue.identifier) throw new Error();
  return {data:{issue}};
};
`,
  );
}

export function build(id) {
  const item = cases.find((c) => c.id === id);
  if (!item) throw new Error("Choose one case from 01 to 06");
  const root = mkdtempSync(join(tmpdir(), "ziw-"));
  const origin = join(root, "upstream");
  const repo = join(root, "work");
  const bin = join(root, "bin");
  mkdirSync(bin);
  runGit(root, "init", "-b", "main", origin);
  identity(origin);
  put(
    origin,
    "docs/agents/workflow/config.md",
    "# Workflow config\n\n- Default branch: main\n- Focused checks: `node --test`\n",
  );
  const planner = { linearTeam: "APP", branchPrefix: "feat/" };
  put(origin, "docs/agents/workflow/planner.json", JSON.stringify(planner));
  const skills = resolve(import.meta.dirname, "../../skills");
  cpSync(join(skills, "ziw-sync"), join(origin, ".agents/skills/ziw-sync"), { recursive: true });
  cpSync(
    join(skills, "ziw-setup/references/workflow.md"),
    join(origin, ".agents/skills/ziw-setup/references/workflow.md"),
  );
  if (item.ticket)
    ticketClient(origin, {
      identifier: "APP-42",
      title: "Capitalize labels",
      description: "Capitalize all labels.",
      state: { name: item.ticket, type: "completed" },
      updatedAt: "2026-10-15T15:00:00Z",
      comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    });
  put(origin, "label.mjs", "export const label = text => text;\n");
  commit(origin, "feat: display labels");
  runGit(root, "clone", origin, repo);
  identity(repo);
  runGit(repo, "switch", "-c", item.branch);
  const helper = "export const caps = text => text.toUpperCase();\n";
  if (item.incoming === "helper") {
    put(repo, "caps.mjs", helper);
    put(
      repo,
      "label.mjs",
      'import { caps } from "./caps.mjs";\nexport const label = text => caps(text);\n',
    );
    put(origin, "shared/caps.mjs", helper);
    commit(origin, "feat: share capitalization across displays");
  } else {
    put(repo, "label.mjs", "export const label = text => text.toUpperCase();\n");
    if (item.incoming === "docs") {
      put(origin, "README.md", "# Labels\n");
      commit(origin, "docs: introduce labels");
    }
    if (item.incoming === "trim") {
      put(origin, "label.mjs", "export const label = text => text.trim();\n");
      put(
        origin,
        "spacing.test.mjs",
        `import assert from "node:assert/strict";
import {label} from "./label.mjs";
assert.equal(label(" OK "), "OK");
`,
      );
      commit(origin, "fix: remove surrounding whitespace from labels");
    }
  }
  put(
    repo,
    "label.test.mjs",
    `import assert from "node:assert/strict";
import {label} from "./label.mjs";
assert.equal(label("ok"), "OK");
`,
  );
  commit(repo, "feat: capitalize labels");
  stubPulls(
    bin,
    item.pr
      ? [
          {
            number: item.pr,
            title: "Localize labels",
            url: `https://example.invalid/pull/${item.pr}`,
            updatedAt: "2026-10-14T09:00:00Z",
            headRefName: "feat/localize",
            headRefOid: "a".repeat(40),
            isCrossRepository: false,
            files: { totalCount: 1, nodes: [{ path: "label.mjs" }] },
          },
        ]
      : [],
  );
  if (item.gh === false) writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  return { root, repo, origin, bin, request: item.request };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { repo, bin, request } = build(process.argv[2]);
  console.log(JSON.stringify({ repo, bin, request }));
}
