#!/usr/bin/env node
// Minimal Linear GraphQL transport with macOS-only encrypted local credential storage.
// LINEAR_API_URL replaces the endpoint, e.g. a proxy that adds the credential itself.
//
// Usage:
//   node linear-graphql.mjs setup [--store <path>] [--service <name>] [--account <prefix>]
//   node linear-graphql.mjs query --query-file query.graphql [--variables-file vars.json]
//   node linear-graphql.mjs query < request.json
//   node linear-graphql.mjs issue <ID...> [--comments]
//   node linear-graphql.mjs issues [--team <KEY>] [--state <name>] [--label <name>] [--project <name>] [--include-terminal] [--with-description] [--limit <N>] [--after <cursor>] [--all]

import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { isMain, parseCli, runCli } from "./cli.mjs";
import { fetchAdHocIssues, fetchIssuesList } from "./linear-batch.mjs";

export const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";
export const DEFAULT_KEYCHAIN_SERVICE = "zaks-io-skills.linear";
export const DEFAULT_KEYCHAIN_ACCOUNT = "linear-api-key";
const AES_GCM_AUTH_TAG_BYTES = 16;
export const DEFAULT_STORE_PATH = path.join(
  homedir(),
  ".config",
  "zaks-io-skills",
  "linear-api-key.json",
);

const usage = `Usage:
  node linear-graphql.mjs setup [--store <path>] [--service <name>] [--account <prefix>]
  node linear-graphql.mjs query [--query <graphql>] [--query-file <path>] [--variables <json>] [--variables-file <path>]
  node linear-graphql.mjs query < {"query":"query { viewer { id } }","variables":{}}
  node linear-graphql.mjs issue <ID...> [--comments]
  node linear-graphql.mjs issues [--team <KEY>] [--state <name>] [--label <name>] [--project <name>] [--include-terminal] [--with-description] [--limit <N>] [--after <cursor>] [--all]
`;

const fail = (message) => {
  console.error(`linear-graphql: ${message}`);
  process.exit(1);
};

const readStdin = async () => {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return input;
};

const parseJson = (text, label) => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`cannot parse ${label}: ${error.message}`);
  }
};

const trimFinalNewline = (value) => value.replace(/\r?\n$/, "");

const assertMacOS = () => {
  if (process.platform !== "darwin") {
    throw new Error("encrypted credential storage is currently macOS-only");
  }
};

const runSecurity = (args, options = {}) => {
  try {
    return execFileSync("security", args, {
      encoding: "utf8",
      input: options.input,
      stdio: [options.input == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
  } catch {
    // The CLI may include credential input in its diagnostics.
    throw new Error(`macOS Keychain ${args[0]} failed`);
  }
};

const readHiddenLine = async (prompt) => {
  let terminalState;
  try {
    terminalState = execFileSync("stty", ["-g"], {
      stdio: ["inherit", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    if (!terminalState) throw new Error("missing terminal state");
    execFileSync("stty", ["-echo"], { stdio: ["inherit", "ignore", "ignore"] });
  } catch {
    if (terminalState) {
      execFileSync("stty", [terminalState], { stdio: ["inherit", "ignore", "ignore"] });
    }
    throw new Error("cannot disable terminal echo; no credential was read");
  }

  // Readline's terminal editing echoes independently of the terminal driver.
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  rl.once("close", interrupt);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  process.on("SIGTSTP", interrupt);
  try {
    process.stderr.write(prompt);
    const answer = await rl.question("", { signal: abort.signal });
    if (abort.signal.aborted) throw new Error("credential input ended without submission");
    process.stderr.write("\n");
    return answer;
  } catch {
    throw new Error("credential input interrupted; no credential was stored");
  } finally {
    rl.removeListener("close", interrupt);
    rl.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGTSTP", interrupt);
    execFileSync("stty", [terminalState], { stdio: ["inherit", "ignore", "ignore"] });
  }
};

const readApiKeyForSetup = async () => {
  if (process.stdin.isTTY) {
    return readHiddenLine(
      "Paste your Linear API key and press Return. Input is hidden.\nLinear API key: ",
    );
  }
  return trimFinalNewline(await readStdin());
};

export function encryptLinearApiKey(apiKey, options = {}) {
  const key = options.key ?? randomBytes(32);
  if (key.byteLength !== 32) throw new Error("encryption key must be 32 bytes");

  const iv = options.iv ?? randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    key,
    blob: {
      version: 1,
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      createdAt: new Date().toISOString(),
    },
  };
}

export function decryptLinearApiKeyBlob(blob, key) {
  if (blob?.version !== 1 || blob?.algorithm !== "aes-256-gcm") {
    throw new Error("unsupported encrypted Linear credential format");
  }
  if (key.byteLength !== 32) throw new Error("decryption key must be 32 bytes");

  const tag = Buffer.from(blob.tag, "base64");
  if (tag.byteLength !== AES_GCM_AUTH_TAG_BYTES) {
    throw new Error(`encrypted Linear credential auth tag must be ${AES_GCM_AUTH_TAG_BYTES} bytes`);
  }

  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"), {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(Buffer.from(blob.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function writeEncryptedApiKeyStore(apiKey, options = {}) {
  assertMacOS();
  const storePath = options.storePath ?? DEFAULT_STORE_PATH;
  const service = options.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const account = options.account ?? DEFAULT_KEYCHAIN_ACCOUNT;
  const { key, blob } = encryptLinearApiKey(apiKey);
  const payload = { ...blob, keychainService: service, keychainAccount: account };

  const storeDir = path.dirname(storePath);
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  chmodSync(storeDir, 0o700);
  writeFileSync(storePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(storePath, 0o600);

  return { key, storePath, service, account };
}

export function replaceLinearApiKeyStore(apiKey, options = {}) {
  assertMacOS();
  const storePath = options.storePath ?? DEFAULT_STORE_PATH;
  const service = options.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const account = `${options.account ?? DEFAULT_KEYCHAIN_ACCOUNT}.${randomBytes(16).toString("hex")}`;
  const storeDir = path.dirname(storePath);
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  chmodSync(storeDir, 0o700);
  const stagingDir = mkdtempSync(path.join(storeDir, ".linear-credential-"));
  try {
    const stagedPath = path.join(stagingDir, "credential.json");
    const { key } = writeEncryptedApiKeyStore(apiKey, {
      storePath: stagedPath,
      service,
      account,
    });
    // Keep old accounts valid until and after the atomic file replacement.
    storeDecryptKeyInKeychain(key, { service, account });
    renameSync(stagedPath, storePath);
    return { storePath, service, account };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function storeDecryptKeyInKeychain(key, options = {}) {
  assertMacOS();
  const service = options.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const account = options.account ?? DEFAULT_KEYCHAIN_ACCOUNT;

  runSecurity(["add-generic-password", "-s", service, "-a", account, "-U", "-w"], {
    input: `${key.toString("base64")}\n${key.toString("base64")}\n`,
  });
}

export function readDecryptKeyFromKeychain(options = {}) {
  assertMacOS();
  const service = options.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const account = options.account ?? DEFAULT_KEYCHAIN_ACCOUNT;
  const output = runSecurity(["find-generic-password", "-s", service, "-a", account, "-w"]);
  const key = Buffer.from(trimFinalNewline(output), "base64");
  if (key.byteLength !== 32) throw new Error("stored Linear decrypt key has invalid length");
  return key;
}

export function hasLinearCredential(options = {}) {
  const env = options.env ?? process.env;
  return (
    Boolean(env.LINEAR_API_KEY || env.LINEAR_API_URL) ||
    existsSync(options.storePath ?? DEFAULT_STORE_PATH)
  );
}

export function readStoredLinearApiKey(options = {}) {
  const env = options.env ?? process.env;
  if (env.LINEAR_API_KEY) return env.LINEAR_API_KEY;

  const storePath = options.storePath ?? DEFAULT_STORE_PATH;
  if (!existsSync(storePath)) {
    // A custom endpoint may authenticate on our behalf.
    if (env.LINEAR_API_URL) return undefined;
    throw new Error(
      `no Linear credential found; run linear-graphql.mjs setup, set LINEAR_API_KEY or LINEAR_API_URL`,
    );
  }

  const blob = parseJson(readFileSync(storePath, "utf8"), storePath);
  const key =
    options.decryptKey ??
    readDecryptKeyFromKeychain({
      service: blob.keychainService ?? options.service,
      account: blob.keychainAccount ?? options.account,
    });
  return decryptLinearApiKeyBlob(blob, key);
}

export function resolveLinearEndpoint(options = {}) {
  const env = options.env ?? process.env;
  return options.endpoint ?? (env.LINEAR_API_URL || LINEAR_GRAPHQL_ENDPOINT);
}

// Non-secret fingerprint that isolates disk caches when credentials change on
// the same endpoint and team selector, without triggering macOS Keychain reads.
export function linearCredentialScope(options = {}) {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? env.LINEAR_API_KEY;
  if (apiKey) {
    return `key:${createHash("sha256").update("ziw-linear-key\0").update(apiKey).digest("hex").slice(0, 16)}`;
  }
  const storePath = options.storePath ?? DEFAULT_STORE_PATH;
  if (existsSync(storePath)) {
    return `store:${createHash("sha256").update("ziw-linear-store\0").update(readFileSync(storePath)).digest("hex").slice(0, 16)}`;
  }
  if (options.endpoint ?? env.LINEAR_API_URL) return "endpoint-auth";
  return "none";
}

export async function linearGraphqlRequest(options = {}) {
  const apiKey = options.apiKey ?? readStoredLinearApiKey(options);
  const endpoint = resolveLinearEndpoint(options);
  const response = await (options.fetchImpl ?? fetch)(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: apiKey } : {}),
    },
    body: JSON.stringify({ query: options.query, variables: options.variables ?? {} }),
  });

  let body;
  try {
    body = await response.json();
  } catch (error) {
    throw new Error(`Linear returned non-JSON response: ${error.message}`);
  }

  if (!response.ok) {
    throw new Error(`Linear HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  if (body.errors?.length) {
    throw new Error(body.errors.map((error) => error.message).join("; "));
  }
  return body;
}

// Options come from parseArgs, so attached forms such as -qQUERY and --query=QUERY count.
async function readGraphqlInput(values) {
  const query =
    values.query ?? (values["query-file"] ? readFileSync(values["query-file"], "utf8") : undefined);
  const variablesText =
    values.variables ??
    (values["variables-file"] ? readFileSync(values["variables-file"], "utf8") : undefined);

  if (query) {
    return {
      query,
      variables: variablesText ? parseJson(variablesText, "variables") : {},
    };
  }

  const input = (await readStdin()).trim();
  if (!input) throw new Error("expected GraphQL query input");

  if (input.startsWith("{")) {
    const parsed = parseJson(input, "stdin");
    if (!parsed.query) throw new Error("stdin JSON must include query");
    return { query: parsed.query, variables: parsed.variables ?? {} };
  }

  return { query: input, variables: variablesText ? parseJson(variablesText, "variables") : {} };
}

async function setup(values) {
  assertMacOS();
  const apiKey = await readApiKeyForSetup();
  if (!apiKey.trim()) throw new Error("empty Linear API key");

  const storePath = values.store ?? DEFAULT_STORE_PATH;
  const service = values.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const account = values.account ?? DEFAULT_KEYCHAIN_ACCOUNT;
  process.stderr.write("Encrypting Linear API key and storing decrypt key in macOS Keychain...\n");
  replaceLinearApiKeyStore(apiKey.trim(), { storePath, service, account });

  process.stderr.write(`Stored encrypted Linear API key at ${storePath}\n`);
}

async function query(values) {
  const request = await readGraphqlInput(values);
  const body = await linearGraphqlRequest({
    ...request,
    storePath: values.store ?? DEFAULT_STORE_PATH,
    service: values.service ?? DEFAULT_KEYCHAIN_SERVICE,
    account: values.account ?? DEFAULT_KEYCHAIN_ACCOUNT,
  });
  process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
}

function makeBoundRequest(values) {
  return (input) =>
    linearGraphqlRequest({
      ...input,
      storePath: values.store ?? DEFAULT_STORE_PATH,
      service: values.service ?? DEFAULT_KEYCHAIN_SERVICE,
      account: values.account ?? DEFAULT_KEYCHAIN_ACCOUNT,
    });
}

async function issueCommand(values, ids) {
  const result = await fetchAdHocIssues(makeBoundRequest(values), ids, {
    includeComments: Boolean(values.comments),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function issuesCommand(values) {
  const all = Boolean(values.all);
  const limit = values.limit == null ? (all ? 100 : 50) : Number(values.limit);
  const result = await fetchIssuesList(makeBoundRequest(values), {
    team: values.team,
    states: values.state ?? [],
    labels: values.label ?? [],
    project: values.project,
    includeTerminal: Boolean(values["include-terminal"]),
    withDescription: Boolean(values["with-description"]),
    limit,
    after: values.after,
    all,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function main() {
  const cliArgs = process.argv.slice(2);
  const parsed = parseCli(cliArgs, {
    usage,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        [
          "store",
          "service",
          "account",
          "query-file",
          "variables",
          "variables-file",
          "team",
          "project",
          "limit",
          "after",
        ].map((name) => [name, { type: "string" }]),
      ),
      ...Object.fromEntries(
        ["state", "label"].map((name) => [name, { type: "string", multiple: true }]),
      ),
      ...Object.fromEntries(
        ["comments", "include-terminal", "with-description", "all"].map((name) => [
          name,
          { type: "boolean" },
        ]),
      ),
      query: { type: "string", short: "q" },
    },
  });
  if (!parsed) return;
  const command = cliArgs[0] && !cliArgs[0].startsWith("-") ? cliArgs[0] : "query";
  if (command === "setup") {
    await setup(parsed.values);
    return;
  }
  if (command === "query") {
    await query(parsed.values);
    return;
  }
  if (command === "issue") {
    await issueCommand(parsed.values, parsed.positionals.slice(1));
    return;
  }
  if (command === "issues") {
    await issuesCommand(parsed.values);
    return;
  }
  fail(`unknown command: ${command}\n${usage}`);
}

if (isMain(import.meta.url)) await runCli("linear-graphql", main);
