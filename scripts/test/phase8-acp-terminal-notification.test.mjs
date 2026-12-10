// Verifies ACP turns must emit one typed terminal notification and that missing or duplicate outcomes are rejected.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  deliverTerminalNotification,
} from "../../integrations/acp/managed-runtime/terminal-notification.mjs";

function acceptedReceipt(init) {
  const { kind } = JSON.parse(init.body);
  return Response.json({ kind, eventRef: "event:test", attemptId: "attempt:test" }, { status: 202 });
}

test("ADR-096/FR-RUNTIME-003: completion is transported as an explicit submission", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-terminal-tool-"));
  const evidencePath = join(root, "PREVIEW_EVIDENCE.jsonl");
  const evidenceRef = `preview-verification:${"a".repeat(64)}`;
  await writeFile(
    evidencePath,
    `${JSON.stringify({ evidenceRef })}\n`,
    "utf8",
  );
  let observed;
  try {
    const result = await deliverTerminalNotification(
      "completion",
      {
        summary: "@manager The assigned Task is complete.",
        artifactRefs: ["artifact:result:1"],
        checkRefs: ["check:self:passed"],
        evidenceRefs: ["evidence:self:1"],
        risks: [],
      },
      {
        base: "http://127.0.0.1:49152",
        token: "attempt-secret",
        previewEvidencePath: evidencePath,
        fetchImpl: async (url, init) => {
          observed = { url: String(url), init };
          return acceptedReceipt(init);
        },
      },
    );
    assert.deepEqual(result, { kind: "submission" });
    assert.equal(observed.url, "http://127.0.0.1:49152/agent/v1/updates");
    assert.equal(observed.init.headers.Authorization, "Bearer attempt-secret");
    const body = JSON.parse(observed.init.body);
    assert.equal(body.kind, "submission");
    assert.equal(body.summary, "@manager The assigned Task is complete.");
    assert.match(body.idempotencyKey, /^terminal-[0-9a-f]{40}$/u);
    assert.deepEqual(body.artifactRefs, ["artifact:result:1"]);
    assert.deepEqual(body.checkRefs, ["check:self:passed"]);
    assert.deepEqual(body.evidenceRefs, ["evidence:self:1", evidenceRef]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ADR-096/NFR-REL-001: identical terminal-tool retries reuse the attempt-scoped idempotency key", async () => {
  const bodies = [];
  const input = {
    summary: "@manager The assigned Task is complete.",
    artifactRefs: ["artifact:result:1"],
  };
  const options = {
    base: "http://127.0.0.1:49152",
    token: "attempt-secret",
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return acceptedReceipt(init);
    },
  };

  await Promise.all([
    deliverTerminalNotification("completion", input, options),
    deliverTerminalNotification("completion", input, options),
  ]);

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].idempotencyKey, bodies[1].idempotencyKey);
});

test("ADR-056/096/PM-120: completion transports the exact typed review report", async () => {
  let body;
  const reviewReport = {
    kind: "focusedRecheck",
    dispositions: [{
      findingId: "finding:review:1",
      expectedGeneration: 3,
      disposition: "resolved",
      evidenceRefs: ["evidence:recheck:1"],
      checkRefs: ["check:recheck:passed"],
      reasonRef: "reason:focused-recheck-passed",
    }],
  };

  await deliverTerminalNotification(
    "completion",
    {
      summary: "@manager The focused recheck is complete.",
      artifactRefs: [],
      evidenceRefs: ["evidence:recheck:1"],
      checkRefs: ["check:recheck:passed"],
      reviewReport,
    },
    {
      base: "http://127.0.0.1:49152",
      token: "attempt-secret",
      fetchImpl: async (_url, init) => {
        body = JSON.parse(init.body);
        return acceptedReceipt(init);
      },
    },
  );

  assert.deepEqual(body.reviewReport, reviewReport);
  assert.equal(body.kind, "submission");
});

test("ADR-078/096: blocked and question notifications preserve their exact kind", async () => {
  for (const notification of ["blocked", "question"]) {
    let body;
    await deliverTerminalNotification(
      notification,
      { summary: `@manager ${notification}` },
      {
        base: "http://127.0.0.1:49152",
        token: "attempt-secret",
        fetchImpl: async (_url, init) => {
          body = JSON.parse(init.body);
          return acceptedReceipt(init);
        },
      },
    );
    assert.equal(body.kind, notification);
    assert.deepEqual(body.artifactRefs, []);
    assert.deepEqual(body.checkRefs, []);
    assert.deepEqual(body.evidenceRefs, []);
    assert.deepEqual(body.risks, []);
  }
});

test("ADR-078: typed bridge rejection remains a content-free tool failure", async () => {
  await assert.rejects(
    deliverTerminalNotification(
      "completion",
      { summary: "@manager done" },
      {
        base: "http://127.0.0.1:49152",
        token: "attempt-secret",
        previewEvidencePath: join(tmpdir(), "missing-preview-evidence.jsonl"),
        fetchImpl: async () => new Response(
          JSON.stringify({ code: "CONSULTANT_TASK_SUBMISSION_CONFLICT" }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        ),
      },
    ),
    /CONSULTANT_TASK_SUBMISSION_CONFLICT/u,
  );
});
