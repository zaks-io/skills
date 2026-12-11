import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ISSUE_KEY_PATTERN, ISSUE_UUID_PATTERN } from "./linear-batch.mjs";

export const LINEAR_CACHE_VERSION = 1;
export const DEFAULT_FULL_REFRESH_TTL_MS = 15 * 60 * 1000;
export const TEAM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const SYNC_SKEW_MS = 60 * 1000;
export const TERMINAL_STATE_TYPES = ["completed", "canceled", "duplicate"];
const MAX_CACHED_TERMINAL_ISSUES = 200;

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

class NonRegularFileError extends Error {}

function canonicalFilePath(filePath) {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

export function assertDistinctCachePath(cacheFile, stateFile) {
  if (!cacheFile || !stateFile) return;
  if (canonicalFilePath(cacheFile) === canonicalFilePath(stateFile)) {
    throw new Error("--linear-cache must not point to the planner state file");
  }
}

export function linearCachePath({ endpoint, selector, credentialScope = "", cacheDir = tmpdir() }) {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "default";
  const hash = createHash("sha256")
    .update(uid)
    .update("\0")
    .update(String(endpoint ?? ""))
    .update("\0")
    .update(String(credentialScope ?? ""))
    .update("\0")
    .update(String(selector ?? ""))
    .digest("hex")
    .slice(0, 16);
  return path.join(cacheDir, `ziw-linear-cache-${hash}.json`);
}

export function readLinearCache(cacheFile, { endpoint, selector, credentialScope = "" }) {
  if (!cacheFile) return null;
  let stat;
  try {
    stat = lstatSync(cacheFile);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
  } catch {
    return null;
  }
  if (
    !isPlainObject(parsed) ||
    parsed.v !== LINEAR_CACHE_VERSION ||
    parsed.endpoint !== endpoint ||
    parsed.selector !== selector ||
    (parsed.credentialScope ?? "") !== credentialScope ||
    !isPlainObject(parsed.team) ||
    typeof parsed.team.id !== "string" ||
    !parsed.team.id ||
    !isPlainObject(parsed.openIssues) ||
    (parsed.terminalIssues !== undefined && !isPlainObject(parsed.terminalIssues)) ||
    (parsed.blockerRelations !== undefined && !isPlainObject(parsed.blockerRelations))
  ) {
    return null;
  }
  return {
    ...parsed,
    openIssues: parsed.openIssues,
    terminalIssues: parsed.terminalIssues ?? {},
    blockerRelations: parsed.blockerRelations ?? {},
  };
}

function writeFileAtomic(targetPath, content) {
  let existing;
  try {
    existing = lstatSync(targetPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new NonRegularFileError(`refusing to overwrite non-regular file ${targetPath}`);
  }
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(tempPath, { force: true });
  }
}

export function writeLinearCache(cacheFile, cache) {
  if (!cacheFile) return false;
  try {
    writeFileAtomic(cacheFile, `${JSON.stringify(cache)}\n`);
    return true;
  } catch (error) {
    if (error instanceof NonRegularFileError) throw error;
    process.stderr.write(`linear-cache: skipped cache write (${error.code ?? "io-error"})\n`);
    return false;
  }
}

export function isTerminalOrArchived(rawIssue) {
  return Boolean(
    rawIssue?.archivedAt ||
    rawIssue?.trashed ||
    TERMINAL_STATE_TYPES.includes(rawIssue?.state?.type),
  );
}

export function issueCacheKey(rawIssue) {
  if (rawIssue?.id) return `uuid:${String(rawIssue.id).toLowerCase()}`;
  if (rawIssue?.identifier) return `key:${String(rawIssue.identifier).toUpperCase()}`;
  return null;
}

// Never advance the delta cursor past syncStartedMs - SYNC_SKEW_MS, because a
// later page can observe a write newer than an update that happened on an
// already-read page during pagination.
export function computeNextSyncCursor(syncStartedMs, previousCursor = null) {
  let cursorMs = syncStartedMs - SYNC_SKEW_MS;
  const previousMs = previousCursor ? Date.parse(previousCursor) : Number.NaN;
  if (Number.isFinite(previousMs) && previousMs > cursorMs) cursorMs = previousMs;
  return new Date(cursorMs).toISOString();
}

function deleteMatchingEntries(recordMap, node) {
  const targetUuid = node.id ? String(node.id).toLowerCase() : null;
  const targetKey = node.identifier ? String(node.identifier).toUpperCase() : null;
  for (const [entryKey, existing] of Object.entries(recordMap)) {
    const matchesUuid = targetUuid && existing?.id?.toLowerCase() === targetUuid;
    const matchesKey = targetKey && existing?.identifier?.toUpperCase() === targetKey;
    if (matchesUuid || matchesKey) delete recordMap[entryKey];
  }
}

export function indexRawIssues(rawIssues) {
  const map = {};
  for (const node of rawIssues ?? []) {
    const key = issueCacheKey(node);
    if (!key) continue;
    deleteMatchingEntries(map, node);
    map[key] = node;
  }
  return map;
}

export function patchInverseRelationStates(openIssues, updatedNodes) {
  const byId = new Map();
  const byKey = new Map();
  for (const node of updatedNodes ?? []) {
    if (node?.id) byId.set(String(node.id).toLowerCase(), node);
    if (node?.identifier) byKey.set(String(node.identifier).toUpperCase(), node);
  }
  if (byId.size === 0 && byKey.size === 0) return;

  for (const [entryKey, openIssue] of Object.entries(openIssues)) {
    const nodes = openIssue?.inverseRelations?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) continue;
    const nextNodes = [];
    let changed = false;
    for (const rel of nodes) {
      const matched =
        (rel?.issue?.id && byId.get(String(rel.issue.id).toLowerCase())) ||
        (rel?.issue?.identifier && byKey.get(String(rel.issue.identifier).toUpperCase()));
      if (!matched) {
        nextNodes.push(rel);
        continue;
      }
      changed = true;
      if (matched.trashed) continue;
      nextNodes.push({
        ...rel,
        issue: {
          ...rel.issue,
          ...(matched.id ? { id: matched.id } : {}),
          ...(matched.identifier ? { identifier: matched.identifier } : {}),
          state: {
            ...(rel.issue?.state ?? {}),
            type: matched.state?.type ?? rel.issue?.state?.type,
          },
        },
      });
    }
    if (changed) {
      openIssues[entryKey] = {
        ...openIssue,
        inverseRelations: { ...openIssue.inverseRelations, nodes: nextNodes },
      };
    }
  }
}

export function pruneTerminalIssues(terminalIssues, maxEntries = MAX_CACHED_TERMINAL_ISSUES) {
  const entries = Object.entries(terminalIssues);
  if (entries.length <= maxEntries) return terminalIssues;
  entries.sort(([, left], [, right]) => {
    const rightMs = Date.parse(right?.updatedAt ?? "") || 0;
    const leftMs = Date.parse(left?.updatedAt ?? "") || 0;
    return rightMs - leftMs;
  });
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function mergeDeltaIssues(cache, deltaNodes) {
  const openIssues = { ...(cache.openIssues ?? {}) };
  const terminalIssues = { ...(cache.terminalIssues ?? {}) };
  const blockerRelations = { ...(cache.blockerRelations ?? {}) };
  const deltaKeys = new Set();
  const deltaUuids = new Set();

  for (const node of deltaNodes ?? []) {
    if (!node || typeof node !== "object") continue;
    if (node.identifier) {
      const upper = String(node.identifier).toUpperCase();
      deltaKeys.add(upper);
      delete blockerRelations[upper];
    }
    if (node.id) {
      const lower = String(node.id).toLowerCase();
      deltaUuids.add(lower);
      delete blockerRelations[lower];
    }

    const key = issueCacheKey(node);
    if (!key) continue;
    deleteMatchingEntries(openIssues, node);
    deleteMatchingEntries(terminalIssues, node);

    if (isTerminalOrArchived(node)) {
      if (!node.trashed) terminalIssues[key] = node;
    } else {
      openIssues[key] = node;
    }
  }

  // Invalidate any cached duplicate chain whose canonical/related issue updated.
  if (deltaKeys.size > 0 || deltaUuids.size > 0) {
    for (const [entryKey, cachedIssue] of Object.entries(blockerRelations)) {
      const referencesUpdated = (cachedIssue?.relations?.nodes ?? []).some((rel) => {
        const relKey = rel?.relatedIssue?.identifier?.toUpperCase();
        const relUuid = rel?.relatedIssue?.id?.toLowerCase();
        return (relKey && deltaKeys.has(relKey)) || (relUuid && deltaUuids.has(relUuid));
      });
      if (referencesUpdated) delete blockerRelations[entryKey];
    }
  }

  patchInverseRelationStates(openIssues, deltaNodes);

  return {
    ...cache,
    openIssues,
    terminalIssues: pruneTerminalIssues(terminalIssues),
    blockerRelations,
  };
}

function formatBodyMarkdown(rawIssue) {
  const issueKey = rawIssue.identifier ? String(rawIssue.identifier).toUpperCase() : null;
  const issueUuid = rawIssue.id ? String(rawIssue.id).toLowerCase() : null;
  const title = String(rawIssue.title ?? "");
  const labels = (rawIssue.labels?.nodes ?? []).map((label) => label.name).filter(Boolean);
  const frontmatterLines = ["---"];
  if (issueKey) frontmatterLines.push(`issueKey: ${JSON.stringify(issueKey)}`);
  if (issueUuid) frontmatterLines.push(`issueUuid: ${JSON.stringify(issueUuid)}`);
  frontmatterLines.push(`title: ${JSON.stringify(title)}`);
  if (rawIssue.url) frontmatterLines.push(`url: ${JSON.stringify(rawIssue.url)}`);
  if (rawIssue.state?.name) frontmatterLines.push(`state: ${JSON.stringify(rawIssue.state.name)}`);
  if (rawIssue.state?.type)
    frontmatterLines.push(`stateType: ${JSON.stringify(rawIssue.state.type)}`);
  frontmatterLines.push(`labels: ${JSON.stringify(labels)}`);
  if (rawIssue.priority != null) frontmatterLines.push(`priority: ${rawIssue.priority}`);
  if (rawIssue.estimate != null) frontmatterLines.push(`estimate: ${rawIssue.estimate}`);
  if (rawIssue.updatedAt) frontmatterLines.push(`updatedAt: ${JSON.stringify(rawIssue.updatedAt)}`);
  frontmatterLines.push("---");

  const headingId = issueKey ?? issueUuid ?? "ISSUE";
  const body = typeof rawIssue.description === "string" ? rawIssue.description.trimEnd() : "";
  return `${frontmatterLines.join("\n")}\n\n# ${headingId}: ${title}\n${body ? `\n${body}\n` : ""}`;
}

export function writeIssueBodies(bodiesDir, rawIssues) {
  const resolvedDir = path.resolve(bodiesDir);
  mkdirSync(resolvedDir, { recursive: true });
  const bodyPathByRef = new Map();

  for (const rawIssue of rawIssues ?? []) {
    if (!rawIssue || typeof rawIssue !== "object") continue;
    const key =
      typeof rawIssue.identifier === "string" && ISSUE_KEY_PATTERN.test(rawIssue.identifier)
        ? rawIssue.identifier.toUpperCase()
        : null;
    const uuid =
      typeof rawIssue.id === "string" && ISSUE_UUID_PATTERN.test(rawIssue.id)
        ? rawIssue.id.toLowerCase()
        : null;
    const stem = key ?? uuid;
    if (!stem) continue;

    const targetPath = path.join(resolvedDir, `${stem}.md`);
    const content = formatBodyMarkdown(rawIssue);
    let unchanged = false;
    try {
      const stat = lstatSync(targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`refusing to overwrite non-regular file ${targetPath}`);
      }
      unchanged = readFileSync(targetPath, "utf8") === content;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!unchanged) writeFileAtomic(targetPath, content);
    if (key) bodyPathByRef.set(key, targetPath);
    if (uuid) bodyPathByRef.set(uuid, targetPath);
  }

  return { bodiesDir: resolvedDir, bodyPathByRef };
}
