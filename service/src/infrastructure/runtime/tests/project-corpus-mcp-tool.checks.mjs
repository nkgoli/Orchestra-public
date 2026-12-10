/** Checks corpus MCP requests use the attempt-bound bridge and preserve typed partial-search outcomes. */

import assert from "node:assert/strict";
import { Client } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOrchestraMcpServer } from "../../../../../integrations/acp/managed-runtime/public-commentary-server.mjs";
import {
  fetchProjectCorpus,
  searchProjectCorpus,
  verifyProjectCorpusRepositoryReference,
} from "../../../../../integrations/acp/managed-runtime/project-corpus.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies endpoint selection, credential separation, and new search identity only on explicit refresh. */
export async function verifyContract() {
  await assertContractCase("ADR-121: MCP corpus operations use only the attempt-bound loopback bridge", async () => {
    const requests = [];

    /** Records corpus request envelopes and returns a scripted successful response. */
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ accepted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const options = { base: "http://127.0.0.1:49152", token: "attempt-secret", fetchImpl };
    await searchProjectCorpus({ text: "alpha", resultLimit: 5, maxTokens: 500, sourceKinds: [] }, options);
    await fetchProjectCorpus({ searchOperationId: "corpus-search:abc", resultId: "corpus-result:def" }, options);
    await verifyProjectCorpusRepositoryReference({
      revision: "a".repeat(40), blobHash: "b".repeat(40), relativePath: "src/a.ts",
      startLine: 1, endLine: 2, symbol: "example",
    }, options);
    assert.deepEqual(requests.map(({ url }) => url), [
      "http://127.0.0.1:49152/agent/v1/corpus/search",
      "http://127.0.0.1:49152/agent/v1/corpus/fetch",
      "http://127.0.0.1:49152/agent/v1/corpus/repository-reference",
    ]);
    for (const { init } of requests) {
      assert.equal(init.headers.Authorization, "Bearer attempt-secret");
      assert.doesNotMatch(init.body, /attempt-secret/u);
      assert.match(JSON.parse(init.body).idempotencyKey, /^corpus-(search|fetch|repository-reference)-[a-f0-9]{40}$/u);
    }
  });

  await assertContractCase("P10SOURCELOOKUP-01/FR-RUNTIME-008: the real MCP tool resolves an exact local commit/path without a caller-known blob", async () => {
    const input = { revision: "a".repeat(40), relativePath: "src/client.ts", startLine: 1, endLine: 12 };
    const blobHash = "b".repeat(40); const requests = [];
    await withCorpusMcp(async client => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find(value => value.name === "corpus_verify_repository_reference");
      assert.deepEqual(tool.inputSchema.required.sort(), ["endLine", "relativePath", "revision", "startLine"]);
      assert.match(tool.description, /local Git objects/u);
      for (const name of ["corpus_search", "corpus_fetch"]) assert.ok(tools.some(value => value.name === name));
      const result = await client.callTool({ name: tool.name, arguments: input });
      assert.notEqual(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).results[0].citation.blobHash, blobHash,
        "the service-selected citation retains its full immutable blob identity");
      const supplied = await client.callTool({ name: tool.name, arguments: { ...input, blobHash } });
      assert.notEqual(supplied.isError, true, "existing exact-blob callers remain compatible");
      assert.equal(requests.length, 2);
      assert.equal(Object.hasOwn(requests[0], "blobHash"), false, "the MCP adapter does not invent a blob hash");
      assert.equal(requests[1].blobHash, blobHash);
      assert.deepEqual(Object.fromEntries(Object.entries(requests[0]).filter(([key]) => key !== "idempotencyKey")), input);
      assert.notEqual(requests[0].idempotencyKey, requests[1].idempotencyKey, "the optional integrity assertion remains part of command identity");
    }, async (url, init) => {
      assert.equal(String(url), "http://127.0.0.1:49152/agent/v1/corpus/repository-reference");
      assert.equal(init.headers.Authorization, "Bearer fixture-corpus-token");
      requests.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ results: [{ citation: { revision: input.revision, relativePath: input.relativePath, blobHash } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    });
  });

  await assertContractCase("P10SOURCELOOKUP-01/FR-RUNTIME-008: supplied blob assertions still validate and private source errors never become tool diagnostics", async () => {
    const input = { revision: "a".repeat(40), relativePath: "src/client.ts", startLine: 1, endLine: 12 };
    const calls = []; const logs = []; const prior = Object.fromEntries(["error", "warn", "log"].map(key => [key, console[key]]));
    for (const key of Object.keys(prior)) console[key] = (...parts) => logs.push(parts.join(" "));
    try {
      await withCorpusMcp(async client => {
        for (const blobHash of ["bad", "b".repeat(41)]) {
          const invalid = await client.callTool({ name: "corpus_verify_repository_reference", arguments: { ...input, blobHash } });
          assert.equal(invalid.isError, true); assert.equal(calls.length, 0, "malformed provided hashes do not cross the bridge");
        }
        const mismatch = await client.callTool({ name: "corpus_verify_repository_reference", arguments: { ...input, blobHash: "c".repeat(40) } });
        assert.equal(mismatch.isError, true);
        assert.equal(mismatch.content[0].text, "PROJECT_CORPUS_SERENA_REFERENCE_INVALID");
        assert.equal(calls[0].blobHash, "c".repeat(40), "a well-formed assertion is forwarded for exact service comparison");
        assert.doesNotMatch(JSON.stringify(mismatch), /source-body-canary|fixture-corpus-token/u);
      }, async (_url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ code: "PROJECT_CORPUS_SERENA_REFERENCE_INVALID", detail: "source-body-canary" }), { status: 409 });
      });
    } finally { for (const key of Object.keys(prior)) console[key] = prior[key]; }
    assert.doesNotMatch(logs.join("\n"), /source-body-canary|fixture-corpus-token/u);
  });

  await assertContractCase("ADR-121: MCP corpus failure returns only a typed reason", async () => {
    for (const code of ["PROJECT_CORPUS_SOURCE_UNAVAILABLE", "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE", "PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED"]) {
    await assert.rejects(
      searchProjectCorpus({ text: "alpha", resultLimit: 1, maxTokens: 1, sourceKinds: [] }, {
        base: "http://127.0.0.1:49152", token: "attempt-secret",
        fetchImpl: async () => new Response(JSON.stringify({ code }), {
          status: 503, headers: { "Content-Type": "application/json" },
        }),
      }),
      (error) => error.message === code,
    );
    }
    const partial = { results: [], unavailableSources: [{ sourceKind: "repository", reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" }] };
    assert.deepEqual(await searchProjectCorpus({ text: "alpha", resultLimit: 1, maxTokens: 1, sourceKinds: [] }, {
      base: "http://127.0.0.1:49152", token: "attempt-secret",
      fetchImpl: async () => new Response(JSON.stringify(partial), { status: 200 }),
    }), partial);
  });

  await assertContractCase("ADR-151: explicit refresh starts a new search while uncertain retries keep their key", async () => {
    const requests = [];
    const options = { base: "http://127.0.0.1:49152", token: "secret", fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body)); return new Response("{}", { status: 200 });
    } };
    const input = { text: "known task", resultLimit: 1, maxTokens: 8192, sourceKinds: ["jira"], canonicalObjectIds: ["task:1"] };
    await searchProjectCorpus(input, options);
    await searchProjectCorpus({ ...input, refreshKey: "after-change" }, options);
    await searchProjectCorpus({ ...input, refreshKey: "after-change" }, options);
    assert.notEqual(requests[0].idempotencyKey, requests[1].idempotencyKey);
    assert.equal(requests[1].idempotencyKey, requests[2].idempotencyKey);
    assert.equal(requests[1].refreshKey, undefined);
    assert.deepEqual(requests[1].canonicalObjectIds, ["task:1"]);
  });
}

/** Exercise the registered MCP schema and callback with an in-memory SDK session and a fixture-only bridge. */
async function withCorpusMcp(run, fetchImpl) {
  const keys = ["ORCHESTRA_AGENT_BRIDGE_URL", "ORCHESTRA_AGENT_BRIDGE_TOKEN", "ORCHESTRA_AGENT_BRIDGE_ROLE"];
  const previous = keys.map(key => [key, process.env[key]]); const originalFetch = globalThis.fetch;
  process.env.ORCHESTRA_AGENT_BRIDGE_URL = "http://127.0.0.1:49152";
  process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN = "fixture-corpus-token";
  process.env.ORCHESTRA_AGENT_BRIDGE_ROLE = "reader";
  globalThis.fetch = fetchImpl;
  const server = createOrchestraMcpServer(); const client = new Client({ name: "corpus-reference-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try { await server.connect(serverTransport); await client.connect(clientTransport); await run(client); }
  finally {
    await client.close(); await server.close(); globalThis.fetch = originalFetch;
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
