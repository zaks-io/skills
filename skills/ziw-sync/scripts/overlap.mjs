import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const pullQuery = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url updatedAt headRefName headRefOid isCrossRepository
        files(first: 100) { totalCount nodes { path } }
      }
    }
  }
}`;

const fileQuery = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      files(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { path }
      }
    }
  }
}`;

class GitHubError extends Error {}

function pages(query, ...args) {
  const result = spawnSync(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "name={repo}",
      "-f",
      `query=${query}`,
      ...args,
    ],
    {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.error?.code === "ENOENT") throw new GitHubError("gh not installed");
  if (result.status !== 0)
    throw new GitHubError("gh API failed, check authentication and repository access");
  const results = JSON.parse(result.stdout);
  if (!results.length || results.some((page) => page.errors?.length))
    throw new GitHubError("GitHub query failed or returned no pages");
  return results.map((page) => page.data.repository);
}

const unavailable = (reason) => ({ status: "unavailable", reason });
const validText = (s) => typeof s === "string" && s.length > 0;
const validDate = (s) => validText(s) && Number.isFinite(Date.parse(s));

export function openPulls(branch, footprint) {
  const items = [];
  const paths = new Set(footprint);
  try {
    for (const { pullRequests } of pages(pullQuery)) {
      for (const pr of pullRequests.nodes) {
        const { number, title, url, updatedAt, headRefName, headRefOid, isCrossRepository, files } =
          pr;
        if (
          !Number.isInteger(number) ||
          ![title, url, headRefName, headRefOid].every(validText) ||
          !validDate(updatedAt) ||
          typeof isCrossRepository !== "boolean"
        )
          return unavailable("incomplete PR metadata");
        if (headRefName === branch && !isCrossRepository) continue;
        const names =
          files.totalCount > files.nodes.length
            ? pages(fileQuery, "-F", `number=${number}`).flatMap(({ pullRequest }) => {
                if (pullRequest.headRefOid !== headRefOid)
                  throw new GitHubError(`PR #${number} changed during collection`);
                return pullRequest.files.nodes.map((f) => f.path);
              })
            : files.nodes.map((f) => f.path);
        if (names.length !== files.totalCount || !names.every(validText))
          return unavailable(`incomplete files for PR #${number}`);
        const overlap = names.filter((name) => paths.has(name)).sort();
        if (overlap.length) items.push({ number, title, url, updatedAt, headRefOid, overlap });
      }
    }
    return { status: "ok", items: items.sort((a, b) => a.number - b.number) };
  } catch (error) {
    return unavailable(error instanceof GitHubError ? error.message : "invalid GitHub response");
  }
}

const ticketQuery = `query($id: String!, $after: String) {
  issue(id: $id) {
    identifier title description updatedAt state { name type }
    comments(first: 50, after: $after) {
      nodes { body createdAt updatedAt }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

export async function ownTicket(id, since) {
  if (!id) return { status: "no ticket" };
  let client;
  try {
    const root = realpathSync(import.meta.dirname);
    client = await import(
      pathToFileURL(resolve(root, "../../ziw-orchestrate/scripts/linear-graphql.mjs"))
    );
  } catch {
    return { id, ...unavailable("cannot load ziw-orchestrate Linear client") };
  }
  if (!client.hasLinearCredential())
    return { id, ...unavailable("no Linear credential or gateway") };
  const comments = [];
  let after = null;
  let ticket;
  try {
    do {
      const { data } = await client.linearGraphqlRequest({
        query: ticketQuery,
        variables: { id, after },
      });
      const { identifier, title, description, updatedAt, state, comments: page } = data.issue;
      if (
        identifier !== id ||
        !validDate(updatedAt) ||
        ![title, state.name, state.type].every(validText) ||
        !(description === null || typeof description === "string") ||
        !Array.isArray(page.nodes)
      )
        throw new Error();
      ticket = { id, title, description, updatedAt, state: { name: state.name, type: state.type } };
      for (const { body, createdAt, updatedAt } of page.nodes) {
        if (!validText(body) || !validDate(createdAt) || !validDate(updatedAt)) throw new Error();
        if (!since || Date.parse(updatedAt) >= Date.parse(since))
          comments.push({ body, createdAt, updatedAt });
      }
      const { hasNextPage, endCursor } = page.pageInfo;
      if (typeof hasNextPage !== "boolean" || (hasNextPage && (!endCursor || after === endCursor)))
        throw new Error();
      after = hasNextPage ? endCursor : null;
    } while (after);
    return {
      ...ticket,
      status: "ok",
      comments,
      changed: !since || Date.parse(ticket.updatedAt) >= Date.parse(since) || comments.length > 0,
    };
  } catch {
    return {
      id,
      ...unavailable("Linear request failed or incomplete, check credentials and issue access"),
    };
  }
}
