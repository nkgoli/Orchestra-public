/** Isolated heap regression: completed Manager turns retain receipts, not delivered context. */
import assert from "node:assert/strict";
import { FakeAcpRuntimeHostClient, FakeAgentTaskEvidenceCollector, agentTaskManifest } from "../../../../../testkit/src/index.mjs";
const { AcpAgentBackend } = await import(process.argv[2] ?? "../../../../dist/infrastructure/runtime/acp-agent-backend.js");

assert.equal(typeof globalThis.gc, "function");
const observedAt = "2026-10-27T23:00:00.000Z";
const capability = {
  capabilityId: "acp:claude", backendId: "acp-runtime",
  runtime: { family: "externalHarness", runtimeId: "claude", version: "test" },
  modelId: null, observedAt, contextWindowTokens: null, tools: ["workspace"],
  permissions: ["workspaceRead", "workspaceWrite", "processExecute"], approvalModes: ["never"],
  workspace: { access: "readWrite", isolatedWorktree: true },
  supports: { send: true, cancel: true, resume: false, toolEvents: true, approvals: false, usage: true, artifacts: false },
  readiness: "ready", quality: "experimental",
};
let sessionKey;
const client = new FakeAcpRuntimeHostClient(async ({ method, params }) => {
  if (method === "session.start") { sessionKey = params.sessionKey; return { sessionKey, backend: "acpx" }; }
  if (method === "turn.start") return { requestId: params.requestId, status: "accepted" };
  if (method === "session.close") return { closed: true };
  throw new Error("UNEXPECTED_TEST_METHOD");
});
const evidence = new FakeAgentTaskEvidenceCollector();
let ordinal = 0;
const backend = new AcpAgentBackend({ client, evidenceCollector: evidence, agent: "claude",
  discovery: { async health() { return { backendId: "acp-runtime", status: "ready", checkedAt: observedAt }; },
    async capabilities() { return [capability]; } }, clock: { now: () => observedAt }, ids: { nextId: () => `event-${++ordinal}` } });

/** No fake transport/evidence recording may retain the contexts measured here. */
async function runTurn(index) {
  const request = { requestId: `request-${index}`, idempotencyKey: `start-${index}`, capabilityId: capability.capabilityId,
    binding: { tenantId: "tenant-1", projectId: "project-1", taskId: "manager-1", attemptId: "attempt-1", workReceiptId: "receipt-1" },
    receipt: { contextReceiptId: `context-${index}`, correlationId: "correlation-1", causationId: `cause-${index}` },
    manifest: agentTaskManifest({ contextReceiptId: `context-${index}` }), instruction: context(index, 1), instructionDigest: "sha256:synthetic" };
  const session = await backend.start(request);
  const input = { inputId: `input-${index}`, idempotencyKey: `send-${index}`, kind: "steer", receipt: request.receipt,
    content: context(index, 2), contentDigest: "sha256:synthetic-input" };
  await backend.send(session.sessionId, input);
  for (const requestId of [request.requestId, input.inputId]) client.emit({ kind: "event",
    payload: { kind: "turn.result", sessionKey, requestId, result: { status: "completed" } } });
  let terminal;
  for await (const event of backend.events(session.sessionId)) terminal = event.type;
  assert.equal(terminal, "TaskCompleted");
  client.requests.length = 0;
  evidence.calls.length = 0;
}

/** Seeded, unique flat strings make heap pressure reproducible without random inputs. */
function context(index, lane) {
  const bytes = Buffer.alloc(192 * 1024);
  let seed = (Math.imul(index + 2, 0x9e3779b1) ^ Math.imul(lane, 0x85ebca6b)) >>> 0;
  for (let offset = 0; offset < bytes.length; offset++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[offset] = seed >>> 24;
  }
  return bytes.toString("base64");
}

await runTurn(-1); // Warm module, shape and evidence paths before measuring.
await new Promise(resolve => setImmediate(resolve));
globalThis.gc(); globalThis.gc();
const before = process.memoryUsage().heapUsed;
for (let index = 0; index < 64; index++) await runTurn(index);
await new Promise(resolve => setImmediate(resolve));
globalThis.gc(); globalThis.gc();
const after = process.memoryUsage().heapUsed;
const growth = after - before;
console.log(JSON.stringify({ turns: 64, deliveredTextBytes: 64 * 512 * 1024, retainedHeapGrowthBytes: growth }));
// These turns delivered 32 MiB of unique text. The pre-fix backend kept the
// prompts twice and inputs once (>48 MiB); generous headroom tolerates GC/JIT
// variation while still detecting retention of even one full context copy.
assert.ok(growth < 12 * 1024 * 1024, `COMPLETED_CONTEXT_RETAINED:${growth}`);
await client.close();
