/** Checks terminal-report delivery preserves replay identity and returns actionable same-Task repair guidance. */

import assert from "node:assert/strict";
import {
  deliverTerminalNotification,
  terminalNotificationToolResult,
} from "../../../../../integrations/acp/managed-runtime/terminal-notification.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercises bounded transient retries, explicit report modes, unchanged authored evidence, and non-routing respondent hints. */
export async function verifyContract() {
  const notificationResponse = (body, options = {}) => Response.json({
    eventRef: "message:1", attemptId: "attempt:1", kind: "submission", ...body,
  }, options);
  await assertContractCase("P10TERMINALDELIVERY-01/FR-RUNTIME-008: sibling Task tools have no hidden shorter transport deadline", async () => {
    const adapters = [
      ["current-task-context", "currentTaskContextToolResult", [{}]],
      ["project-artifacts", "projectArtifactToolResult", ["list", {}]],
      ["project-corpus", "searchProjectCorpus", [{ query: "source" }]],
      ["project-deliberation", "contributeToProjectDeliberation", [{ sessionId: "room:1", sequence: 1, kind: "note", content: "Check" }]],
      ["project-diagrams", "projectDiagramReadToolResult", ["list", {}]],
      ["project-memory", "writeProjectMemory", [{ key: { name: "test" }, content: "Result" }]],
      ["project-memory", "projectReportReadToolResult", [{ recordId: "report:1" }]],
      ["project-trace", "readTraceToolResult", [{}]],
      ["research-run", "recordResearchStep", [{ kind: "note", text: "Result" }]],
      ["technical-collaboration", "technicalCollaborationRequest", ["inbox", {}]],
    ];
    const originalTimeout = AbortSignal.timeout, deadlines = [];
    AbortSignal.timeout = ms => { deadlines.push(ms); return new AbortController().signal; };
    try {
      for (const [file, name, args] of adapters) {
        const adapter = await import(`../../../../../integrations/acp/managed-runtime/${file}.mjs`);
        let dispatched = false;
        const options = { base: "http://127.0.0.1:1", token: "test",
          environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 600_000 }) },
          fetchImpl: async () => { dispatched = true; throw new Error("TEST_TRANSPORT_UNAVAILABLE"); } };
        await adapter[name](...args, options).catch(error => assert.equal(error.message, "TEST_TRANSPORT_UNAVAILABLE"));
        assert.equal(dispatched, true, `${file} reached its authenticated transport`);
      }
      assert.deepEqual(deadlines, adapters.map(() => 600_000));
    } finally { AbortSignal.timeout = originalTimeout; }
  });
  await assertContractCase("P10TERMINALDELIVERY-01/FR-RUNTIME-008: notification retries share the configured deadline and preserve uncertainty", async () => {
    const originalTimeout = AbortSignal.timeout;
    const controller = new AbortController(), deadlines = [], signals = [];
    AbortSignal.timeout = ms => { deadlines.push(ms); return controller.signal; };
    try {
      let calls = 0;
      const options = { base: "http://127.0.0.1:1", token: "test", previewEvidencePath: "Z:/absent",
        environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 600_000 }) }, wait: async () => {},
        fetchImpl: async (_url, init) => {
          signals.push(init.signal); calls++;
          if (calls === 1) throw new TypeError("private transport details must not appear");
          controller.abort(new DOMException("private timeout details", "TimeoutError"));
          init.signal.throwIfAborted();
        } };
      const result = await terminalNotificationToolResult("completion", { summary: "Saved locally" }, options);
      assert.equal(calls, 2, "do not restart an expired deadline for a third send");
      assert.deepEqual(deadlines, [600_000], "one configured allowance covers all sends");
      assert.equal(signals[0], signals[1]);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /AGENT_NOTIFICATION_TIMEOUT.*may already be saved/u);
      assert.doesNotMatch(result.content[0].text, /private|not accepted/u);
      // A separate tool call gets a fresh deadline; the preceding call intentionally expired.
      AbortSignal.timeout = () => new AbortController().signal;
      const nested = await terminalNotificationToolResult("blocked", { summary: "Need input" }, { ...options,
        fetchImpl: async () => notificationResponse({ error: { code: "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN" } }, { status: 409 }) });
      assert.match(nested.content[0].text, /^ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN/u);
    } finally { AbortSignal.timeout = originalTimeout; }
    const cancelled = new AbortController(); cancelled.abort();
    let calls = 0;
    const result = await terminalNotificationToolResult("question", { summary: "Question" }, {
      base: "http://127.0.0.1:1", token: "test", signal: cancelled.signal,
      fetchImpl: async (_url, init) => { calls++; init.signal.throwIfAborted(); }, wait: async () => assert.fail("no retry after cancellation") });
    assert.equal(calls, 1);
    assert.match(result.content[0].text, /^AGENT_NOTIFICATION_CANCELLED/u);
  });
  await assertContractCase("ADR-207/FR-RUNTIME-009: transient result delivery reuses its exact receipt and partial results keep working", async () => {
    const bodies = [];
    const options = { base: "http://127.0.0.1:1", token: "private", previewEvidencePath: "Z:/absent",
      wait: async () => {}, fetchImpl: async (_url, init) => {
        bodies.push(init.body);
        if (bodies.length === 1) throw new Error("lost acknowledgement");
        if (bodies.length === 2) return notificationResponse({}, { status: 503 });
        return notificationResponse({ kind: "progress", outcome: "needsWork" }, { status: 202 });
      } };
    const result = await terminalNotificationToolResult("completion", { summary: "A required check failed." }, options);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0].text, /Report saved.*same Task/u);
    assert.equal(bodies.length, 3);
    assert.equal(new Set(bodies).size, 1);
    const guidance = "Edits awaiting commit. Continue this same Task, checkout and conversation; commit intended changes and resubmit.";
    const repair = await terminalNotificationToolResult("completion", { summary: "Documented fix." }, { ...options,
      fetchImpl: async () => notificationResponse({ kind: "progress", outcome: "needsWork",
        reasonCode: "PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED", guidance }, { status: 202 }) });
    assert.equal(repair.content[0].text, guidance, "repair details must reach the existing provider conversation");
    assert.doesNotMatch(repair.content[0].text, /Stop this turn/u);
    const question = await terminalNotificationToolResult("question", { summary: "Which target?" }, { ...options,
      fetchImpl: async () => notificationResponse({ kind: "question" }, { status: 202 }) });
    assert.match(question.content[0].text, /Continue independent work/u);
    let parsed = 0;
    const truncated = await terminalNotificationToolResult("completion", { summary: "Incomplete check." }, { ...options,
      fetchImpl: async () => ++parsed === 1 ? new Response('{"outcome":', { status: 202 })
        : notificationResponse({ kind: "progress", outcome: "needsWork" }, { status: 202 }) });
    assert.equal(parsed, 2);
    assert.match(truncated.content[0].text, /Report saved.*same Task/u);

  });
  await assertContractCase("P10TERMINALDELIVERY-01/PM-125: only a durable matching receipt can claim notification success", async () => {
    for (const body of [{}, { kind: "blocked", eventRef: "event:1", attemptId: "attempt:1" },
      { kind: "submission", eventRef: "", attemptId: "attempt:1" },
      { kind: "submission", eventRef: "event:1", attemptId: "attempt:1", outcome: "unknown" }]) {
      const sends = [];
      const result = await terminalNotificationToolResult("completion", { summary: "Ready" }, {
        base: "http://127.0.0.1:1", token: "test", previewEvidencePath: "Z:/absent", wait: async () => {},
        fetchImpl: async (_url, request) => { sends.push(request.body); return Response.json(body, { status: 202 }); },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /AGENT_NOTIFICATION_RECEIPT_INVALID.*may already be saved/u);
      assert.equal(sends.length, 3);
      assert.equal(new Set(sends).size, 1, "a malformed response never creates a new report identity");
    }
  });
  await assertContractCase("ADR-203/PM-125: completion forwards one structured final report with stable retry identity", async () => {
    const bodies = [];
    const input = { summary: "Counter complete.", files: ["src/counter, draft.ts"],
      checks: [{ name: "browser interactions", outcome: "passed", details: "Increase, decrease and reset passed." }] };
    const options = { base: "http://127.0.0.1:43110", token: "test-token", previewEvidencePath: "Z:\\missing-preview-evidence.jsonl",
      fetchImpl: async (url, request) => {
        assert.equal(new URL(url).pathname, "/agent/v1/updates", "no extra checkpoint call");
        bodies.push(JSON.parse(request.body));
        return notificationResponse({}, { status: 202 });
      } };
    const result = await terminalNotificationToolResult("completion", input, options);
    assert.match(result.content[0].text, /no separate checkpoint/u);
    await deliverTerminalNotification("completion", input, options);
    await deliverTerminalNotification("completion", { ...input, checks: [{ ...input.checks[0], outcome: "failed" }] }, options);
    assert.deepEqual(bodies[0].files, input.files);
    assert.deepEqual(bodies[0].checks, input.checks);
    assert.equal(bodies[0].idempotencyKey, bodies[1].idempotencyKey);
    assert.notEqual(bodies[0].idempotencyKey, bodies[2].idempotencyKey);
    await deliverTerminalNotification("completion", { ...input, reportOnly: true }, options);
    await deliverTerminalNotification("completion", { ...input, reportOnly: true }, options);
    assert.equal(bodies[3].reportOnly, true);
    assert.equal(bodies[3].idempotencyKey, bodies[4].idempotencyKey);
    assert.notEqual(bodies[0].idempotencyKey, bodies[3].idempotencyKey, "delivery mode is part of retry identity");
    const repositoryChanges = { mode: "commit", paths: ["docs/guide.md", "deleted.md"] };
    await deliverTerminalNotification("completion", { ...input, repositoryChanges }, options);
    assert.deepEqual(bodies[5].repositoryChanges, repositoryChanges);
    const kept = await terminalNotificationToolResult("completion", { ...input,
      repositoryChanges: { ...repositoryChanges, mode: "keepUncommitted" } }, options);
    assert.notEqual(bodies[5].idempotencyKey, bodies[6].idempotencyKey);
    assert.match(kept.content[0].text, /intentionally left uncommitted/u);
  });
  await assertContractCase("P10CTX-10/REQ-112/FR-RUNTIME-004: rejected report returns actionable reference guidance without repair or response content leakage", async () => {
    const requests = [];
    const report = { kind: "consolidatedReview", findings: [{ supportingCoordinates: ["corpus-search:missing"] }] };
    const result = await terminalNotificationToolResult("completion", {
      summary: "@manager Review result.", reviewReport: report, artifactRefs: ["artifact:report"],
    }, { base: "http://127.0.0.1:43110", token: "test-token", previewEvidencePath: "Z:\\missing-preview-evidence.jsonl",
      fetchImpl: async (_url, request) => {
        requests.push(JSON.parse(request.body));
        return { ok: false, status: 409, json: async () => ({ code: "CONSULTANT_TASK_REVIEW_SUPPORTING_REFERENCE_MISSING", message: "private-canary-payload" }) };
      } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /top-level artifactRefs, checkRefs or evidenceRefs/u);
    assert.doesNotMatch(result.content[0].text, /private-canary-payload|corpus-search:missing/u);
    assert.equal(requests.length, 1, "no hidden retry");
    assert.deepEqual(requests[0].evidenceRefs, [], "no service-authored missing evidence");
    assert.deepEqual(requests[0].reviewReport, report);
    const selfCheckReport = { criteria: [{ criterionIndex: 1, passed: true, checkRef: "check:one", evidenceRefs: ["evidence:one"] }],
      evidence: [{ requirementIndex: 0, refs: ["evidence:one"] }] };
    const rejected = await terminalNotificationToolResult("completion", { summary: "Checked result.", selfCheckReport }, {
      base: "http://127.0.0.1:43110", token: "test-token", previewEvidencePath: "Z:\\missing-preview-evidence.jsonl",
      fetchImpl: async (_url, request) => {
        requests.push(JSON.parse(request.body));
        return notificationResponse({ code: "HUMAN_TASK_REQUIRED_SELF_CHECKS_MISSING_OR_FAILED", message: "private-canary-payload" }, { status: 409 });
      },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /one row per acceptanceCriteria entry.*zero-based criterionIndex/u);
    assert.match(rejected.content[0].text, /top-level checkRefs.*top-level evidenceRefs/u);
    assert.doesNotMatch(rejected.content[0].text, /private-canary-payload/u);
    assert.equal(requests.length, 2, "invalid reports are never silently repaired or retried");
    assert.deepEqual(requests[1].selfCheckReport, selfCheckReport);
    // P10REPAIR-01/ADR-336: a review Task's missing report names what to add.
    const unreviewed = await terminalNotificationToolResult("completion", { summary: "Reviewed." }, {
      base: "http://127.0.0.1:43110", token: "test-token", previewEvidencePath: "Z:\\missing-preview-evidence.jsonl",
      fetchImpl: async () => notificationResponse({ code: "CONSULTANT_TASK_REVIEW_REPORT_REQUIRED" }, { status: 409 }),
    });
    assert.equal(unreviewed.isError, true);
    assert.match(unreviewed.content[0].text, /reviewReport whose kind matches TASK\.json executionContract\.reviewTask\.kind/u);
  });

  await assertContractCase("ADR-133: question notification carries an optional non-routing respondent hint", async () => {
    const requests = [];

    /** Records notification bodies to compare question hints with completion payloads. */
    const fetchImpl = async (url, options) => {
      requests.push({ url: String(url), body: JSON.parse(options.body) });
      return notificationResponse({ kind: JSON.parse(options.body).kind }, { status: 202 });
    };
    await deliverTerminalNotification("question", {
      summary: "Which compatibility boundary applies?",
      suggestedRespondent: "agent:compatibility",
    }, {
      base: "http://127.0.0.1:43110",
      token: "attempt-token",
      fetchImpl,
    });
    await deliverTerminalNotification("completion", {
      summary: "The bounded result is complete.",
      suggestedRespondent: "agent:ignored",
    }, {
      base: "http://127.0.0.1:43110",
      token: "attempt-token",
      fetchImpl,
      previewEvidencePath: "Z:\\missing-preview-evidence.jsonl",
    });

    assert.equal(
      requests[0].body.suggestedRespondent,
      "agent:compatibility",
    );
    assert.equal("suggestedRespondent" in requests[1].body, false);
  });
}
