/** Checks memory, report, and deliberation tools cross the attempt-bound HTTP bridge. */

import assert from "node:assert/strict";
import {
  writeProjectMemory, projectReportReadToolResult,
} from "../../../../../integrations/acp/managed-runtime/project-memory.mjs";
import {
  contributeToProjectDeliberation,
  readProjectDeliberation,
} from "../../../../../integrations/acp/managed-runtime/project-deliberation.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies exact references, write identities, untrusted result metadata, and typed version conflicts. */
export async function verifyContract() {
  await assertContractCase("ADR-124: MCP memory writes use only the attempt-bound loopback bridge", async () => {
    const requests = [];

    /** Records bridge requests and returns the response fixture for the current memory or deliberation case. */
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        recordId: "memory:one",
        version: 1,
        governance: "accepted",
        epistemic: "unverified",
        trust: "untrusted_data",
      }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };
    const result = await writeProjectMemory({
      key: "release-branch",
      content: "The release branch is selected explicitly.",
    }, {
      base: "http://127.0.0.1:49152",
      token: "attempt-secret",
      fetchImpl,
    });
    assert.equal(result.trust, "untrusted_data");
    assert.equal(requests[0].url, "http://127.0.0.1:49152/agent/v1/memory");
    assert.equal(requests[0].init.headers.Authorization, "Bearer attempt-secret");
    assert.doesNotMatch(requests[0].init.body, /attempt-secret/u);
    const body = JSON.parse(requests[0].init.body);
    assert.equal(body.key, "release-branch");
    assert.match(body.idempotencyKey, /^memory-write-[a-f0-9]{40}$/u);
  });

  await assertContractCase("ADR-124: MCP memory failures expose only a typed reason code", async () => {
    await assert.rejects(
      writeProjectMemory({ key: "release-branch", content: "value" }, {
        base: "http://127.0.0.1:49152",
        token: "attempt-secret",
        fetchImpl: async () => new Response(JSON.stringify({
          code: "PROJECT_MEMORY_VERSION_CONFLICT",
        }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      }),
      /PROJECT_MEMORY_VERSION_CONFLICT/u,
    );
  });

  await assertContractCase("ADR-134: MCP deliberation tools use only the attempt-bound pull channel", async () => {
    const requests = [];

    /** Records bridge requests and returns the response fixture for the current memory or deliberation case. */
    const fetchImpl = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        sessionId: "design-review",
        contributions: [],
      }), {
        status: String(url).endsWith("/contributions") ? 201 : 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    await contributeToProjectDeliberation({
      sessionId: "design-review",
      sequence: 2,
      kind: "counterclaim",
      content: "The cancellation case is not covered by that evidence.",
      inReplyTo: { recordId: "deliberation:prior", version: 1 },
    }, {
      base: "http://127.0.0.1:49152",
      token: "attempt-secret",
      fetchImpl,
    });
    await readProjectDeliberation({ sessionId: "design-review" }, {
      base: "http://127.0.0.1:49152",
      token: "attempt-secret",
      fetchImpl,
    });
    assert.equal(
      requests[0].url,
      "http://127.0.0.1:49152/agent/v1/deliberation/contributions",
    );
    const contribution = JSON.parse(requests[0].init.body);
    assert.equal(contribution.sequence, 2);
    assert.deepEqual(contribution.inReplyTo, {
      recordId: "deliberation:prior",
      version: 1,
    });
    assert.match(contribution.idempotencyKey, /^deliberation-[a-f0-9]{40}$/u);
    assert.doesNotMatch(requests[0].init.body, /attempt-secret/u);
    assert.equal(
      requests[1].url,
      "http://127.0.0.1:49152/agent/v1/deliberation/read",
    );
    assert.deepEqual(JSON.parse(requests[1].init.body), {
      sessionId: "design-review",
    });
  });
  await assertContractCase("MEM-101/PM-133: report reads use exact memory coordinates and the attempt-bound bridge", async () => {
    let request;
    const result = await projectReportReadToolResult({ recordId: "memory:report" }, {
      base: "http://127.0.0.1:49152", token: "attempt-secret", fetchImpl: async (url, init) => {
        request = { url: String(url), init };
        return Response.json({ content: "# Report", trust: "untrusted_data" });
      },
    });
    assert.equal(request.url, "http://127.0.0.1:49152/agent/v1/reports/read");
    assert.deepEqual(JSON.parse(request.init.body), { recordId: "memory:report" });
    assert.match(result.content[0].text, /untrusted_data/);
    assert.doesNotMatch(result.content[0].text, /attempt-secret/);
  });

}
