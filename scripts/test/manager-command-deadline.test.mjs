/** P10MCPSTOPCAUSE-01: tool deadlines retain receipts, distinguish stop causes and leave time for their response. */
import assert from "node:assert/strict";
import test from "node:test";
import { managerCommandRequest, registerManagerCommandTools } from "../../integrations/acp/managed-runtime/manager-commands.mjs";
import { mcpReceiptDeadlineMs, mcpNativeDeadlineMs } from "../../integrations/acp/runtime-host/mcp-deadline.js";
import { withCodexMcpToolTimeouts } from "../../integrations/acp/runtime-host/acp-adapter-profiles.js";

const CALL_ID = "01234567-89ab-4cde-8fab-0123456789ab";
const input = { requestId: "retained-command", title: "Existing work", assignments: [] };
const decode = result => JSON.parse(result.content[0].text);

/** Advance only injected time; tests run no real deadlines or network requests. */
function fakeClock() {
  let time = 0;
  let sequence = 0;
  const pending = new Map();
  return {
    pending,
    now: () => time,
    schedule: (run, delay) => { const id = ++sequence; pending.set(id, { run, at: time + delay }); return id; },
    unschedule: id => pending.delete(id),
    advance: amount => {
      time += amount;
      for (const [id, entry] of [...pending]) if (entry.at <= time) { pending.delete(id); entry.run(); }
    },
  };
}

function options(clock, extra = {}) {
  return { base: "http://127.0.0.1:43210", token: "private-token-canary", callId: CALL_ID,
    environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 30_000 }) },
    now: clock.now, schedule: clock.schedule, unschedule: clock.unschedule, ...extra };
}

test("An early asset assignment needs its own confirmed One shot goal receipt", async () => {
  const assignment = { kind: "design", artifactPolicy: "projectOutput", acceptanceCriteria: ["One tree"] };
  const work = { requestId: "tree", stageId: "phase-0", startPlanning: { goal: "Grow a garden" }, assignments: [assignment] };
  const draft = { status: "recorded", action: "created", plan: { version: 1, accepted: false },
    designOpening: true, planning: { stageId: "phase-0", explicitReview: false } };
  const calls = [];
  const run = async (receipt, args = work) => {
    calls.length = 0;
    return decode(await managerCommandRequest("delegate_work", args, options(fakeClock(), { fetchImpl: async (url, { body }) => {
      calls.push({ command: url.pathname.split("/").at(-1), ...JSON.parse(body) });
      if (!receipt) throw new Error("lost");
      return Response.json(calls.length === 1 ? receipt : { status: "committed" });
    } })));
  };
  const result = await run(draft);
  assert.deepEqual(calls.map(c => c.command), ["plan_edit", "delegate_work"]);
  assert.equal(calls[0].requestId, result.planningReceipt.requestId);
  assert.deepEqual(calls[0].arguments, { expectedVersion: 0, openDesign: true, ops: [{ op: "setGoal", goal: "Grow a garden" }] });
  assert.equal(calls[1].requestId, "tree");
  assert.deepEqual(calls[1].arguments, { stageId: "phase-0", assignments: [assignment], designPlanVersion: 1 });
  for (const receipt of [null, { ...draft, designOpening: false }, { ...draft, status: "unknown" },
    { ...draft, plan: { version: 2 } }, { ...draft, planning: { stageId: "phase-0", explicitReview: true } }]) {
    assert.equal((await run(receipt)).delegation, "notDispatched");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].requestId, result.planningReceipt.requestId);
  }
  for (const invalid of [{ kind: "implementation" }, { dependsOn: ["another"] }, { action: "publishPreview" },
    { publishToProject: true }, { artifactPolicy: "workspaceChanges" }, { acceptanceCriteria: "stage.doneWhen" }]) {
    assert.equal((await run(draft, { ...work, assignments: [{ ...assignment, ...invalid }] })).status, "rejected");
    assert.equal(calls.length, 0);
  }
});

/** A private opening has two ordinary effect receipts even when the model makes one call. */
test("One shot chains the authored assignment only to a confirmed automatic planning receipt", async () => {
  const work = { requestId: "handoff", stageId: "build", title: "Private build",
    submitPlanning: { expectedVersion: 1, criteria: [{ criterion: "Ready", met: true }], summary: "Ready", artifacts: ["Designs/home"] },
    assignments: [{ kind: "implementation", artifactPolicy: "projectOutput", profileId: "owner" }] };
  const plan = { accepted: true, activeStageIds: ["build"], version: 3, waitingOnYou: [] };
  const success = { status: "recorded", action: "stageApproved", plan, oneShotHandoff: true };
  const calls = [];
  const call = async (receipt, command = work) => {
    calls.length = 0;
    return decode(await managerCommandRequest("delegate_work", command, options(fakeClock(), {
      fetchImpl: async (url, { body }) => {
        calls.push({ command: url.pathname.split("/").at(-1), ...JSON.parse(body) });
        if (receipt === undefined) throw new Error("connection lost");
        return { status: 200, json: async () => calls.length === 1 ? receipt : { status: "committed" } };
      },
    })));
  };
  const result = await call(success);
  assert.deepEqual(calls.map(c => c.command), ["submit_stage", "delegate_work"]);
  const [opening, assignment] = calls;
  assert.equal(result.planningReceipt.requestId, opening.requestId);
  assert.notEqual(opening.requestId, work.requestId);
  assert.deepEqual(opening.arguments, { ...work.submitPlanning, stageId: "phase-0", handoffStageId: "build" });
  assert.equal(assignment.requestId, work.requestId);
  assert.equal(assignment.arguments.submitPlanning, undefined);
  assert.equal(assignment.arguments.openingPlanVersion, 3);
  assert.deepEqual(assignment.arguments.assignments, work.assignments);
  for (const receipt of [undefined, { status: "rejected" }, { ...success, oneShotHandoff: false },
    { ...success, action: "stageSubmitted" }, { ...success, plan: { ...plan, version: 4 } },
    { ...success, plan: { ...plan, activeStageIds: [] } }, { ...success, plan: { ...plan, waitingOnYou: ["Approval"] } }]) {
    const stopped = await call(receipt);
    assert.equal(calls.length, 1);
    assert.equal(stopped.delegation, "notDispatched");
    assert.equal(stopped.requestId, opening.requestId);
    assert.equal(stopped.delegationRequestId, work.requestId);
  }
  // The exact stage criteria must come from the confirmed revision, never from guessed defaults.
  const first = { ...work.assignments[0], ref: "intro", acceptanceCriteria: "stage.doneWhen" };
  const inherited = { ...work, assignments: [first] };
  const handoffCriteria = ["The first screen opens", "Keyboard controls work"];
  await call({ ...success, handoffCriteria }, inherited);
  assert.deepEqual(calls[1].arguments.assignments, [{ ...first, acceptanceCriteria: handoffCriteria }]);
  assert.equal(first.acceptanceCriteria, "stage.doneWhen");
  for (const invalid of [undefined, [], [" "], [null], ["x".repeat(81)], Array(9).fill("x")]) {
    assert.equal((await call({ ...success, handoffCriteria: invalid }, inherited)).delegation, "notDispatched");
    assert.equal(calls.length, 1);
  }

  const intro = { ...first, acceptanceCriteria: ["Introduction opens"] };
  const credits = { ...first, ref: "credits", acceptanceCriteria: ["Credits open"] };
  const batch = { ...work, assignments: [intro, credits] };
  await call(success, batch);
  assert.deepEqual(calls[1].arguments.assignments, batch.assignments);
  assert.equal(calls[1].arguments.openingPlanVersion, 3);
  assert.equal(calls.length, 2, "one service request files both independent outcomes");
  assert.equal((await call({ ...success, oneShotHandoff: false }, batch)).delegation, "notDispatched");
  assert.equal(calls.length, 1);
  for (const assignments of [[first, credits], [{ ...first, planTaskId: "partial" }], [intro, intro], [],
    ...[{ publishToProject: true }, { action: "publishPreview" }, { historyPolicy: "rewrite" }, { reviewedAssets: [{}] },
      { dependsOn: ["intro"] }, { taskDependencyWorkItemIds: ["other"] }, { artifactPolicy: "workspaceChanges" },
    ].map(change => [intro, { ...credits, ...change }])]) {
    assert.equal((await call(success, { ...work, assignments })).code, "MANAGER_TOOL_HANDOFF_INVALID");
    assert.equal(calls.length, 0, "invalid batch cannot advance Phase 0");
  }
  const refused = await call({ status: "rejected", instruction: "Supply the missing design." });
  assert.equal(refused.instruction, "Supply the missing design.");
  const clock = fakeClock();
  const pending = managerCommandRequest("delegate_work", work, options(clock, {
    fetchImpl: async url => {
      if (url.pathname.endsWith("submit_stage")) {
        clock.advance(25_000);
        return { status: 200, json: async () => success };
      }
      clock.advance(5_000);
      throw new Error("deadline");
    },
  }));
  const interrupted = decode(await pending);
  assert.equal(interrupted.reasonCode, "MANAGER_TOOL_DEADLINE_EXCEEDED");
  assert.equal(interrupted.planningReceipt.requestId, opening.requestId);
  assert.equal(interrupted.requestId, work.requestId);
  assert.equal(clock.pending.size, 0);
  for (const change of [{ historyPolicy: "rewrite" }, { action: "publishPreview" }, { publishToProject: true }, { kind: "approval" }, { reviewedAssets: [{}] }]) {
    assert.equal((await call(success, { ...work, assignments: [{ ...work.assignments[0], ...change }] })).status, "rejected");
    assert.equal(calls.length, 0);
  }
});

/** A dispatched command has no response until its signal stops the exchange. */
function pendingFetch(observe = () => undefined) {
  return async (url, request) => {
    observe(url, request);
    return new Promise((resolve, reject) => {
      request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
      if (request.signal.aborted) reject(request.signal.reason);
    });
  };
}

const saveDesign = { requestId: "design-retry", name: "autumn", expectedRevision: 2,
  design: { screens: [{ id: "gate" }, { id: "lake" }] } };
const designSaved = { status: "recorded", design: { name: "autumn", revision: 3, screens: 2 }, warnings: ["Review contrast"] };
const pngBytes = (size, id) => {
  const bytes = Buffer.alloc(size);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, id.charCodeAt(0)]);
  return bytes.toString("base64");
};
const shot = (id, extra = {}) => ({ name: "autumn", revision: 3, screen: { id }, mediaType: "image/png",
  data: pngBytes(9, id), ...extra });

test("A Manager can inspect two screens on the saved revision with one model call and the unchanged write receipt", async () => {
  const clock = fakeClock(), calls = [], handlers = new Map(), pending = [];
  registerManagerCommandTools({ registerTool: (name, schema, fn) => handlers.set(name, { schema, fn }) }, options(clock, {
    fetchImpl: async (url, request) => {
      const body = JSON.parse(request.body);
      calls.push({ path: url.pathname, auth: request.headers.Authorization, body, redirect: request.redirect });
      if (url.pathname.endsWith("/design_write")) return Response.json(designSaved);
      return new Promise(resolve => pending.push(() => resolve(Response.json(shot(body.screen)))));
    },
  }));
  const { schema, fn } = handlers.get("design_write");
  const ids = ["gate", "lake"];
  assert.deepEqual(schema.inputSchema.screenshots.parse(ids), ids);
  assert.equal(schema.inputSchema.screenshots.safeParse([...ids, "third"]).success, false);
  const ordinary = await fn(saveDesign, {});
  assert.equal(calls.length, 1);
  assert.equal(ordinary.content.length, 1);
  const inspecting = fn({ ...saveDesign, screenshots: ids }, {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2, "both reads dispatched after the save, before either image returns");
  assert.deepEqual(calls[1], calls[0], "the optional inspection is absent from the durable command");
  assert.deepEqual(calls.slice(2), ids.map(screen => ({ path: "/agent/v1/designs/image", auth: "Bearer private-token-canary",
    body: { name: "autumn", screen, revision: 3 }, redirect: "error" })));
  pending.reverse().forEach(finish => finish());
  const result = await inspecting;
  assert.deepEqual(decode(result), { ...decode(ordinary), screenshots: [{ screen: "gate", imageNumber: 1 }, { screen: "lake", imageNumber: 2 }] });
  assert.deepEqual(result.content.slice(1), ids.map(id => ({ type: "image", data: shot(id).data, mimeType: "image/png" })));
  assert.equal(clock.pending.size, 0);
});

test("An invalid inspection cannot dispatch a save or read. A refused, lost or unconfirmed save never reads a screenshot", async () => {
  const clock = fakeClock();
  let calls = 0;
  const run = (screenshots, send) => managerCommandRequest("design_write", { ...saveDesign, screenshots },
    options(clock, { fetchImpl: async () => { calls++; return send(); } }));
  for (const bad of [null, [], ["gate", "lake", "third"], ["gate", "gate"], ["missing"], ["../gate"]]) {
    assert.equal(decode(await run(bad)).code, "DESIGN_SCREENSHOTS_INVALID");
  }
  assert.equal(calls, 0);
  for (const send of [() => Response.json({ status: "rejected" }, { status: 409 }), () => { throw new Error("lost"); },
    () => Response.json({ status: "recorded", design: { name: "autumn", revision: 9 } }), () => Response.json({ status: "unknown" })]) {
    calls = 0;
    const result = await run(["gate"], send);
    assert.equal(calls, 1);
    assert.equal(result.content.some(item => item.type === "image"), false);
  }
  assert.equal(clock.pending.size, 0);
});

test("A partial, stale or oversized screenshot batch preserves the save and returns only matching images in budget", async () => {
  for (const [reply, code] of [
    [() => Response.json(shot("lake", { revision: 4 })), "DESIGN_SCREENSHOT_MISMATCH"],
    [() => Response.json(shot("lake", { name: "elsewhere" })), "DESIGN_SCREENSHOT_MISMATCH"],
    [() => Response.json(shot("other")), "DESIGN_SCREENSHOT_MISMATCH"],
    [() => Response.json({ code: "DESIGN_RENDER_FAILED", detail: "private" }, { status: 503 }), "DESIGN_SCREENSHOT_UNAVAILABLE"],
    [() => Response.json(shot("lake", { data: "QUJDRA==" })), "DESIGN_IMAGE_INVALID"],
    [() => Response.json(shot("lake", { data: pngBytes(3_670_016, "lake") })), "DESIGN_SCREENSHOT_BATCH_FULL"],
    [() => Response.json(shot("lake", { data: pngBytes(3_670_017, "lake") })), "DESIGN_IMAGE_TOO_LARGE_TO_SHOW"],
  ]) {
    const clock = fakeClock();
    let saves = 0;
    const result = await managerCommandRequest("design_write", { ...saveDesign, screenshots: ["gate", "lake"] }, options(clock, {
      fetchImpl: async (url, request) => {
        if (url.pathname.endsWith("/design_write")) { saves++; return Response.json(designSaved); }
        return JSON.parse(request.body).screen === "gate" ? Response.json(shot("gate")) : reply();
      },
    }));
    assert.equal(saves, 1);
    assert.equal(result.isError, false);
    assert.equal(decode(result).status, "recorded");
    assert.deepEqual(decode(result).warnings, designSaved.warnings);
    assert.match(decode(result).inspect, /design_screenshot.*Do not repeat/u);
    assert.equal(decode(result).screenshots[1].unavailable, code);
    assert.equal(result.content.length, 2);
    assert.equal(result.content[1].data, shot("gate").data);
    assert.doesNotMatch(result.content[0].text, /private/u);
  }
});

test("Screenshot inspection respects both deadlines and SDK cancellation without losing the accepted mutation", async () => {
  for (const stop of ["drawing", "overall", "cancel"]) {
    const clock = fakeClock(), external = new AbortController(), reads = [];
    const call = managerCommandRequest("design_write", { ...saveDesign, screenshots: ["gate"] }, options(clock, {
      signal: external.signal, environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ designToolMs: 25_000, toolCallMs: 30_000 }) },
      fetchImpl: async (url, request) => {
        if (url.pathname.endsWith("/design_write")) {
          if (stop === "overall") clock.advance(29_000);
          return Response.json(designSaved);
        }
        return pendingFetch(() => reads.push(request))(url, request);
      },
    }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 1);
    if (stop === "cancel") external.abort();
    else clock.advance(stop === "overall" ? 1000 : 25_000);
    assert.equal(reads[0].signal.aborted, true);
    const result = await call;
    assert.equal(decode(result).status, "recorded");
    assert.equal(decode(result).requestId, saveDesign.requestId);
    assert.equal(result.isError, false);
    assert.equal(result.content.length, 1);
    assert.equal(clock.pending.size, 0);
  }
});

test("P10MCPSTOPCAUSE-01/FR-RUNTIME-008: configured tool, receipt and native deadlines are strictly ordered", () => {
  const previous = process.env.ORCHESTRA_RUNTIME_LIMITS;
  try {
    for (const allowance of [30_000, 120_000, 600_000, 3_600_000]) {
      process.env.ORCHESTRA_RUNTIME_LIMITS = JSON.stringify({ toolCallMs: allowance });
      const server = { url: "http://127.0.0.1:1/orchestra" };
      for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
        const output = JSON.parse(withCodexMcpToolTimeouts(JSON.stringify({ id: 1, method, params: { config: {
          mcp_servers: { orchestra: server, custom: { ...server, tool_timeout_sec: 7 } },
        } } })));
        const nativeMs = output.params.config.mcp_servers.orchestra.tool_timeout_sec * 1000;
        assert.ok(allowance < mcpReceiptDeadlineMs(allowance));
        assert.ok(mcpReceiptDeadlineMs(allowance) < nativeMs);
        assert.equal(nativeMs, mcpNativeDeadlineMs(allowance));
        assert.equal(output.params.config.mcp_servers.custom.tool_timeout_sec, 7, "explicit native overrides remain exact");
      }
    }
  } finally {
    if (previous === undefined) delete process.env.ORCHESTRA_RUNTIME_LIMITS;
    else process.env.ORCHESTRA_RUNTIME_LIMITS = previous;
  }
});

test("P10MCPSTOPCAUSE-01: an external signal never removes the configured Manager deadline", async () => {
  const clock = fakeClock(), external = new AbortController(), notes = [], sent = [];
  const call = managerCommandRequest("delegate_work", input, options(clock, { signal: external.signal,
    onTrace: note => notes.push(note), fetchImpl: pendingFetch((_url, request) => sent.push(request)) }));
  clock.advance(29_999);
  assert.equal(sent[0].signal.aborted, false);
  clock.advance(1);
  const result = decode(await call);
  assert.equal(result.reasonCode, "MANAGER_TOOL_DEADLINE_EXCEEDED");
  assert.equal(result.delivery, "unknown");
  assert.equal(result.requestId, input.requestId);
  assert.equal(result.callId, CALL_ID);
  assert.equal(sent.length, 1, "a stopped mutation is never replayed");
  assert.equal(sent[0].headers["X-Orchestra-Tool-Call-Id"], CALL_ID);
  assert.match(result.instruction, /recordId=requestId.*reuse requestId and arguments/u);
  assert.equal(external.signal.aborted, false);
  assert.equal(clock.pending.size, 0);
  assert.deepEqual(notes, [
    { callId: CALL_ID, stage: "started", outcome: "started", reasonCode: "MANAGER_TOOL_STARTED", delivery: "notDispatched", durationMs: 0, deadlineMs: 30_000 },
    { callId: CALL_ID, stage: "stopped", outcome: "timedOut", reasonCode: "MANAGER_TOOL_DEADLINE_EXCEEDED", delivery: "unknown", durationMs: 30_000, deadlineMs: 30_000 },
  ]);
});

test("P10MCPSTOPCAUSE-01: incoming MCP cancellation is distinct and never attributed to a human", async () => {
  const clock = fakeClock(), external = new AbortController(), notes = [];
  const call = managerCommandRequest("delegate_work", input, options(clock, { signal: external.signal,
    onTrace: note => notes.push(note), fetchImpl: pendingFetch() }));
  clock.advance(15);
  external.abort(new Error("private cancellation text canary"));
  const result = decode(await call);
  assert.equal(result.reasonCode, "MANAGER_TOOL_PROTOCOL_CANCELLED");
  assert.equal(result.delivery, "unknown");
  assert.equal(notes.at(-1).outcome, "cancelled");
  assert.equal(notes.at(-1).durationMs, 15);
  assert.doesNotMatch(JSON.stringify([notes, result]), /private cancellation|private-token|human|user cancelled/u);
  assert.equal(clock.pending.size, 0);
});

test("P10MCPSTOPCAUSE-01: an already cancelled call is known not dispatched", async () => {
  const clock = fakeClock(), external = new AbortController();
  external.abort();
  let calls = 0;
  const result = decode(await managerCommandRequest("delegate_work", input, options(clock, {
    signal: external.signal, fetchImpl: async () => { calls++; throw new Error("must not run"); },
  })));
  assert.equal(calls, 0);
  assert.equal(result.reasonCode, "MANAGER_TOOL_PROTOCOL_CANCELLED");
  assert.equal(result.delivery, "notDispatched");
  assert.equal(clock.pending.size, 0);
});

test("P10MCPSTOPCAUSE-01: invalid local request preparation remains not dispatched and call identities cannot carry content", async () => {
  const circular = {}; circular.self = circular;
  for (const [extra, preparedInput] of [[{ base: "invalid base canary" }, input], [{}, { ...input, circular }]]) {
    const clock = fakeClock();
    let calls = 0;
    const result = decode(await managerCommandRequest("delegate_work", preparedInput, options(clock, {
      ...extra, fetchImpl: async () => { calls++; throw new Error("must not run"); },
    })));
    assert.equal(result.delivery, "notDispatched");
    assert.equal(result.reasonCode, "MANAGER_TOOL_TRANSPORT_ERROR");
    assert.equal(calls, 0);
    assert.equal(clock.pending.size, 0);
  }
  const clock = fakeClock();
  let header;
  await managerCommandRequest("get_work", {}, options(clock, { callId: "private trace canary",
    fetchImpl: async (_url, request) => { header = request.headers["X-Orchestra-Tool-Call-Id"]; return Response.json({}); },
  }));
  assert.match(header, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
});

test("P10MCPSTOPCAUSE-01: the first stop cause survives a deadline and protocol cancellation race", async () => {
  for (const first of ["protocol", "deadline"]) {
    const clock = fakeClock(), external = new AbortController();
    const call = managerCommandRequest("delegate_work", input, options(clock, { signal: external.signal, fetchImpl: pendingFetch() }));
    if (first === "protocol") external.abort();
    clock.advance(30_000);
    if (first === "deadline") external.abort();
    const result = decode(await call);
    assert.equal(result.reasonCode, first === "protocol" ? "MANAGER_TOOL_PROTOCOL_CANCELLED" : "MANAGER_TOOL_DEADLINE_EXCEEDED");
  }
});

test("P10MCPSTOPCAUSE-01: the registered Manager handler forwards the SDK signal and trace context", async () => {
  const clock = fakeClock(), sdk = new AbortController(), notes = [], handlers = new Map();
  let observed;
  registerManagerCommandTools({ registerTool: (name, _schema, handler) => handlers.set(name, handler) }, options(clock, {
    onTrace: note => notes.push(note), fetchImpl: pendingFetch((_url, request) => { observed = request; }),
  }));
  const call = handlers.get("delegate_work")(input, { signal: sdk.signal, requestId: 7 });
  sdk.abort();
  const result = decode(await call);
  assert.equal(observed.signal.aborted, true);
  assert.equal(result.reasonCode, "MANAGER_TOOL_PROTOCOL_CANCELLED");
  assert.equal(result.callId, CALL_ID);
  assert.equal(notes.at(-1).callId, CALL_ID);
});

test("P10MCPSTOPCAUSE-01: a committed mutation with a lost response keeps its request identity and is not retried", async () => {
  const clock = fakeClock(), sent = [];
  const lostResponse = options(clock, { fetchImpl: async (_url, request) => {
    sent.push(request);
    // The service committed, but the transport cannot prove its result to this call.
    throw Object.assign(new Error("private response canary"), { cause: { code: "ECONNRESET" } });
  } });
  const failure = decode(await managerCommandRequest("delegate_work", input, lostResponse));
  assert.equal(failure.reasonCode, "MANAGER_TOOL_CONNECTION_LOST");
  assert.equal(failure.delivery, "unknown");
  assert.equal(failure.requestId, input.requestId);
  assert.equal(sent.length, 1);
  assert.match(failure.instruction, /reuse requestId and arguments/u);
  const reconciled = decode(await managerCommandRequest("delegate_work", input, { ...lostResponse,
    fetchImpl: async (_url, request) => { sent.push(request); return Response.json({ status: "committed", taskIds: ["task:existing"] }); },
  }));
  assert.equal(reconciled.status, "committed");
  assert.equal(sent[0].body, sent[1].body, "an explicit identical retry carries the same service identity");
  assert.doesNotMatch(JSON.stringify(failure), /private response|private-token/u);
});

test("P10MCPSTOPCAUSE-01: successful, rejected and unknown responses trace closed outcomes without blocking on diagnostics", async () => {
  for (const [statusCode, status, expected] of [[200, "committed", "succeeded"], [409, "rejected", "failed"], [503, "unknown", "failed"]]) {
    const clock = fakeClock(), notes = [];
    const result = await managerCommandRequest("delegate_work", input, options(clock, {
      onTrace: note => { notes.push(note); return new Promise(() => undefined); },
      fetchImpl: async () => Response.json({ status }, { status: statusCode }),
    }));
    assert.equal(result.isError, status === "unknown");
    if (status !== "committed") assert.equal(decode(result).callId, CALL_ID, "typed failure responses retain their trace reference");
    assert.equal(notes.at(-1).outcome, expected);
    assert.equal(notes.at(-1).delivery, "observed");
    assert.equal(notes.at(-1).stage, "completed");
    assert.equal(clock.pending.size, 0);
  }
  const clock = fakeClock();
  const result = await managerCommandRequest("delegate_work", input, options(clock, {
    onTrace: () => { throw new Error("private diagnostic canary"); }, fetchImpl: async () => Response.json({ status: "committed" }),
  }));
  assert.equal(result.isError, false, "diagnostic hook failure cannot stop the command");
  for (const status of [401, 404]) {
    const notes = [];
    const rejected = await managerCommandRequest("delegate_work", input, options(fakeClock(), {
      onTrace: note => notes.push(note), fetchImpl: async () => Response.json({ code: "HTTP_REJECTION" }, { status }),
    }));
    assert.equal(rejected.isError, false, "an HTTP refusal never invites transport replay");
    assert.equal(decode(rejected).status, "rejected");
    assert.equal(decode(rejected).callId, CALL_ID);
    assert.equal(notes.at(-1).reasonCode, "MANAGER_TOOL_COMMAND_REJECTED");
  }
});
