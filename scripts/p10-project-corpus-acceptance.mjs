/** Exercise packaged corpus MCP discovery and authenticated route forwarding against a synthetic loopback receiver on Windows. */

import { startOwnedMcpFixture } from "./mcp-http-fixture.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";

import { Client } from "../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";

if (process.platform !== "win32") {
  throw new Error("ADR-121 packaged managed-runtime qualification requires Windows");
}

const token = "p10pc-attempt-secret";
const requests = [];
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  requests.push({ url: request.url, authorization: request.headers.authorization, body });
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ accepted: true, operation: request.url }));
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const address = server.address();
if (typeof address === "string" || address === null) throw new Error("Loopback listener unavailable");

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const runtimeRoot = path.join(repositoryRoot, "app", "src-tauri", "resources", "agent-runtime");
const client = new Client({ name: "orchestra-p10pc-qualification", version: "1.0.0" }, { capabilities: {} });
let http;
try {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry) => typeof entry[1] === "string"),
  );
  environment.ORCHESTRA_AGENT_BRIDGE_URL = `http://127.0.0.1:${address.port}`;
  environment.ORCHESTRA_AGENT_BRIDGE_TOKEN = token;
  http = await startOwnedMcpFixture(runtimeRoot, environment);
  const endpoint = http.servers.find(server => server.name === "orchestra");
  await withTimeout(client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: Object.fromEntries(endpoint.headers.map(h => [h.name, h.value])) } })), 15_000, "MCP initialize");
  const listed = await withTimeout(client.listTools(), 15_000, "tools/list");
  const corpusTools = listed.tools.map(({ name }) => name).filter((name) => name.startsWith("corpus_")).sort();
  assert.deepEqual(corpusTools, [
    "corpus_fetch",
    "corpus_search",
    "corpus_verify_repository_reference",
  ]);
  const calls = [
    ["corpus_search", { text: "exact symbol", resultLimit: 5, maxTokens: 2_048, sourceKinds: [] }],
    ["corpus_fetch", {
      searchOperationId: `corpus-search:${"a".repeat(48)}`,
      resultId: `corpus-result:${"b".repeat(48)}`,
    }],
    ["corpus_verify_repository_reference", {
      revision: "c".repeat(40), blobHash: "d".repeat(40), relativePath: "src/exact.ts",
      startLine: 1, endLine: 2, symbol: "exactSymbol",
    }],
  ];
  for (const [name, arguments_] of calls) {
    const result = await withTimeout(client.callTool({ name, arguments: arguments_ }), 15_000, name);
    assert.notEqual(result.isError, true);
  }
  // Tool success alone does not prove the bridge used the intended route or attempt credential.
  assert.deepEqual(requests.map(({ url }) => url), [
    "/agent/v1/corpus/search",
    "/agent/v1/corpus/fetch",
    "/agent/v1/corpus/repository-reference",
  ]);
  for (const request of requests) {
    assert.equal(request.authorization, `Bearer ${token}`);
    assert.match(request.body.idempotencyKey, /^corpus-(?:search|fetch|repository-reference)-[a-f0-9]{40}$/u);
    assert.equal(JSON.stringify(request.body).includes(token), false);
  }
  process.stdout.write(`${JSON.stringify({
    schemaVersion: "orchestra.p10-project-corpus-qualification.v1",
    target: "win32-x64",
    corpusTools,
    operations: requests.map(({ url }) => url),
    transport: "attempt-authenticated-loopback-http",
    taskFiltering: "absent",
  })}\n`);
} finally {
  await client.close().catch(() => undefined);
  await http?.close();
  await new Promise((resolve) => server.close(resolve));
}

/** Bound the wait and clear its timer; the underlying operation is not cancelled when the deadline wins. */
async function withTimeout(promise, timeoutMs, operation) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out during ${operation}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
