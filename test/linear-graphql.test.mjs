import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createCipheriv } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  decryptLinearApiKeyBlob,
  encryptLinearApiKey,
  hasLinearCredential,
  linearGraphqlRequest,
  readStoredLinearApiKey,
} from "../skills/ziw-orchestrate/scripts/linear-graphql.mjs";

test("Linear credential encryption round trips without plaintext in the store blob", () => {
  const apiKey = "lin_api_secret_for_tests";
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(12, 3);
  const { blob } = encryptLinearApiKey(apiKey, { key, iv });

  assert.equal(decryptLinearApiKeyBlob(blob, key), apiKey);
  assert.doesNotMatch(JSON.stringify(blob), /lin_api_secret_for_tests/);
});

test("Linear credential decryption rejects valid nonstandard GCM authentication tags", () => {
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(12, 3);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 12 });
  const ciphertext = Buffer.concat([cipher.update("lin_api_short_tag", "utf8"), cipher.final()]);
  const blob = {
    version: 1,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };

  assert.throws(
    () => decryptLinearApiKeyBlob(blob, key),
    /encrypted Linear credential auth tag must be 16 bytes/,
  );
});

test("Keychain decrypt key is passed through stdin instead of process arguments", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-keychain-"));
  const fakeSecurity = path.join(dir, "security");
  const argsPath = path.join(dir, "args");
  const stdinPath = path.join(dir, "stdin");
  const key = Buffer.alloc(32, 11);
  const encodedKey = key.toString("base64");
  const moduleUrl = pathToFileURL(
    path.resolve("skills/ziw-orchestrate/scripts/linear-graphql.mjs"),
  ).href;

  writeFileSync(
    fakeSecurity,
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_SECURITY_ARGS"\nIFS= read -r first\nIFS= read -r second\nprintf "%s\\n%s" "$first" "$second" > "$FAKE_SECURITY_STDIN"\n',
  );
  chmodSync(fakeSecurity, 0o755);

  try {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `Object.defineProperty(process, "platform", { value: "darwin" }); const { storeDecryptKeyInKeychain } = await import(${JSON.stringify(moduleUrl)}); storeDecryptKeyInKeychain(Buffer.from(${JSON.stringify(encodedKey)}, "base64"), { service: "test-service", account: "test-account" });`,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          FAKE_SECURITY_ARGS: argsPath,
          FAKE_SECURITY_STDIN: stdinPath,
          PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        },
      },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(argsPath, "utf8").trim().split("\n"), [
      "add-generic-password",
      "-s",
      "test-service",
      "-a",
      "test-account",
      "-U",
      "-w",
    ]);
    assert.equal(readFileSync(argsPath, "utf8").includes(encodedKey), false);
    assert.equal(readFileSync(stdinPath, "utf8"), `${encodedKey}\n${encodedKey}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stored Linear credential can be decrypted with injected key material", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-linear-"));
  const storePath = path.join(dir, "linear.json");
  const key = Buffer.alloc(32, 9);
  const { blob } = encryptLinearApiKey("lin_api_stored_for_tests", {
    key,
    iv: Buffer.alloc(12, 4),
  });
  writeFileSync(storePath, JSON.stringify(blob), "utf8");

  const apiKey = readStoredLinearApiKey({
    env: {},
    storePath,
    decryptKey: key,
  });

  assert.equal(apiKey, "lin_api_stored_for_tests");
});

test("Linear GraphQL request injects authorization without exposing auth in body", async () => {
  let observed;
  const body = await linearGraphqlRequest({
    apiKey: "lin_api_request_for_tests",
    query: "query Viewer { viewer { id } }",
    variables: { team: "SKI" },
    fetchImpl: async (url, init) => {
      observed = { url, init };
      return {
        ok: true,
        json: async () => ({ data: { viewer: { id: "viewer-id" } } }),
      };
    },
  });

  assert.equal(observed.init.headers.Authorization, "lin_api_request_for_tests");
  assert.equal(JSON.parse(observed.init.body).variables.team, "SKI");
  assert.doesNotMatch(observed.init.body, /lin_api_request_for_tests/);
  assert.deepEqual(body.data.viewer, { id: "viewer-id" });
});

test("LINEAR_API_URL replaces the endpoint and needs no local credential", async () => {
  const env = { LINEAR_API_URL: "http://127.0.0.1:8766/linear-api" };
  const storePath = path.join(tmpdir(), "ziw-linear-missing", "linear.json");
  let observed;
  const body = await linearGraphqlRequest({
    env,
    storePath,
    query: "query Viewer { viewer { id } }",
    fetchImpl: async (url, init) => {
      observed = { url, init };
      return { ok: true, json: async () => ({ data: { viewer: { id: "viewer-id" } } }) };
    },
  });

  assert.equal(hasLinearCredential({ env, storePath }), true);
  assert.equal(hasLinearCredential({ env: {}, storePath }), false);
  assert.equal(observed.url, "http://127.0.0.1:8766/linear-api");
  assert.equal("Authorization" in observed.init.headers, false);
  assert.deepEqual(body.data.viewer, { id: "viewer-id" });
});

test("LINEAR_API_URL keeps sending LINEAR_API_KEY when both are set", async () => {
  let observed;
  await linearGraphqlRequest({
    env: {
      LINEAR_API_URL: "https://linear.example/graphql",
      LINEAR_API_KEY: "lin_api_env_for_tests",
    },
    query: "{ viewer { id } }",
    fetchImpl: async (url, init) => {
      observed = { url, init };
      return { ok: true, json: async () => ({ data: {} }) };
    },
  });

  assert.equal(observed.url, "https://linear.example/graphql");
  assert.equal(observed.init.headers.Authorization, "lin_api_env_for_tests");
});

test("linear-graphql issue and issues CLI commands batch reads over LINEAR_API_URL in one query each", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ziw-linear-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, "mock-fetch.mjs");
  const requestLog = path.join(dir, "requests.jsonl");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  const payload = JSON.parse(init.body);
  appendFileSync(${JSON.stringify(requestLog)}, JSON.stringify({ url, ...payload }) + "\\n");
  if (payload.variables?.limit != null) {
    const secondPage = payload.variables.after === "cursor-1";
    return {
      ok: true,
      json: async () => ({
        data: {
          issues: {
            pageInfo: { hasNextPage: !secondPage, endCursor: secondPage ? null : "cursor-1" },
            nodes: [
              { id: secondPage ? "u2" : "u1", identifier: secondPage ? "SKI-13" : "SKI-12", title: "Listed" },
            ],
          },
        },
      }),
    };
  }
  return {
    ok: true,
    json: async () => ({
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { id: "u1", identifier: "SKI-12", title: "First", description: "Body 1" },
          ],
        },
      },
    }),
  };
};
`,
  );
  const script = path.resolve("skills/ziw-orchestrate/scripts/linear-graphql.mjs");
  const missingStore = path.join(dir, "missing-store.json");
  const env = {
    ...process.env,
    LINEAR_API_URL: "http://127.0.0.1:8766/linear-api",
    LINEAR_API_KEY: "",
  };

  const issueRes = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      script,
      "issue",
      "SKI-12",
      "SKI-99",
      "SKI-2147483648",
      "--comments",
      "--store",
      missingStore,
    ],
    { encoding: "utf8", env },
  );
  assert.equal(issueRes.status, 0, issueRes.stderr);
  const issueOut = JSON.parse(issueRes.stdout);
  assert.deepEqual(
    issueOut.issues.map((item) => item.identifier),
    ["SKI-12"],
  );
  assert.deepEqual(issueOut.missing, ["SKI-99", "SKI-2147483648"]);

  const listRes = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      script,
      "issues",
      "--team",
      "SKI",
      "--state",
      "Todo,Triage",
      "--label",
      "zaks-io/skills",
      "--project",
      "Roadmap",
      "--limit",
      "25",
      "--store",
      missingStore,
    ],
    { encoding: "utf8", env },
  );
  assert.equal(listRes.status, 0, listRes.stderr);
  const listOut = JSON.parse(listRes.stdout);
  assert.equal(listOut.issues[0].identifier, "SKI-12");
  assert.equal(listOut.hasNextPage, true);
  assert.equal(listOut.endCursor, "cursor-1");

  const page2Res = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      script,
      "issues",
      "--team",
      "SKI",
      "--after",
      "cursor-1",
      "--store",
      missingStore,
    ],
    { encoding: "utf8", env },
  );
  assert.equal(page2Res.status, 0, page2Res.stderr);
  assert.deepEqual(
    JSON.parse(page2Res.stdout).issues.map((item) => item.identifier),
    ["SKI-13"],
  );

  const allRes = spawnSync(
    process.execPath,
    ["--import", preload, script, "issues", "--team", "SKI", "--all", "--store", missingStore],
    { encoding: "utf8", env },
  );
  assert.equal(allRes.status, 0, allRes.stderr);
  const allOut = JSON.parse(allRes.stdout);
  assert.deepEqual(
    allOut.issues.map((item) => item.identifier),
    ["SKI-12", "SKI-13"],
  );
  assert.equal(allOut.hasNextPage, false);

  const logged = readFileSync(requestLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(logged.length, 5, "1 batched issue + 1 page1 + 1 --after page2 + 2 --all pages");
  assert.match(
    logged[0].query,
    /attachments\(.*github\.com.*\/pull\/.*\)\s*\{\s*pageInfo.*\s*nodes \{ url \}/,
  );
  assert.match(logged[0].query, /comments\(first: 50\)/);
  assert.deepEqual(logged[0].variables.filter.and[1], { number: { in: [12, 99] } });
  assert.deepEqual(logged[1].variables.limit, 25);
  assert.deepEqual(logged[1].variables.filter.and[1], {
    state: { name: { in: ["Todo", "Triage"] } },
  });
  assert.equal(logged[2].variables.after, "cursor-1");
});
