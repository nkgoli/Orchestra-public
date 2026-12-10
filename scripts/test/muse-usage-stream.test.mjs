/** FR-RUNTIME-003/008, FR-COST-003, ADR-396: deterministic Muse usage fixtures distinguish live spend, saved history and terminal reconciliation. */
import assert from "node:assert/strict";
import test from "node:test";
import { createMuseUsageStream } from "../../integrations/acp/runtime-host/muse-usage-stream.js";

const rpc = value => JSON.stringify({ jsonrpc: "2.0", ...value });
function send(stream, id, method, sessionId) {
  const line = rpc({ id, method, params: sessionId === undefined ? {} : { sessionId } });
  assert.equal(stream.toAdapter(line), line);
}
function fresh(stream, sessionId) {
  send(stream, `new-${sessionId}`, "session/new");
  stream.fromAdapter(rpc({ id: `new-${sessionId}`, result: { sessionId } }));
}
function update(stream, sessionId, counts, extra = {}) {
  const native = { sessionUpdate: "usage_update", used: 600, size: 9000,
    cost: { amount: 0.02, currency: "USD", _meta: { muse: { estimate: true } } },
    ...extra, _meta: { museCumulative: counts, source: "native", usage: { inputTokens: 99999 }, ...extra._meta } };
  const [line] = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId, update: native } }));
  const forwarded = JSON.parse(line).params.update;
  assert.equal(forwarded.used, native.used);
  assert.equal(forwarded.size, native.size);
  assert.deepEqual(forwarded.cost, native.cost);
  assert.deepEqual(forwarded._meta.museCumulative, native._meta.museCumulative);
  assert.equal(forwarded._meta.source, "native");
  return forwarded._meta.usage;
}
function finish(stream, id, usage, stopReason = "end_turn") {
  const line = rpc({ id, result: { stopReason, ...(usage === undefined ? {} : { usage }) } });
  const lines = stream.fromAdapter(line);
  assert.equal(lines.at(-1), line, "the native terminal response remains unchanged");
  const increments = lines.slice(0, -1).map(value => JSON.parse(value).params.update._meta.usage);
  return { line, lines, increments };
}

const counts = (promptTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) => ({
  promptTokens, outputTokens, totalTokens: promptTokens + outputTokens, cacheReadTokens, cacheWriteTokens,
});

test("FR-RUNTIME-003/008, FR-COST-003: Muse live increments and exact prompt totals account once across lifecycle boundaries", () => {
  {
    const stream = createMuseUsageStream(); fresh(stream, "s"); send(stream, 1, "session/prompt", "s");
    assert.deepEqual(update(stream, "s", counts(1400, 800, 200, 30)),
      { inputTokens: 1170, outputTokens: 800, cachedReadTokens: 200, cachedWriteTokens: 30 });
    assert.equal(update(stream, "s", counts(1400, 800, 200, 30)), undefined, "replayed totals are not new spend");
    assert.deepEqual(update(stream, "s", counts(1700, 1000, 300, 30)),
      { inputTokens: 200, outputTokens: 200, cachedReadTokens: 100, cachedWriteTokens: 0 });
    const terminal = finish(stream, 1, { inputTokens: 1800, outputTokens: 1100, totalTokens: 2900,
      cachedReadTokens: 300, cachedWriteTokens: 50, thoughtTokens: 70 });
    assert.deepEqual(terminal.increments, [{ inputTokens: 80, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 20, thoughtTokens: 70 }]);
    assert.deepEqual(stream.fromAdapter(terminal.line), [terminal.line], "repeated terminal response is idempotent");
    const settled = JSON.parse(terminal.lines[0]).params.update;
    assert.equal(settled.used, 600); assert.equal(settled.size, 9000);
    send(stream, 2, "session/prompt", "s");
    assert.deepEqual(update(stream, "s", counts(1900, 1200, 320, 50)),
      { inputTokens: 80, outputTokens: 100, cachedReadTokens: 20, cachedWriteTokens: 0 }, "final residual advanced the cumulative baseline");
    assert.deepEqual(finish(stream, 2, { inputTokens: 100, outputTokens: 100, cachedReadTokens: 20, cachedWriteTokens: 0 }).increments, []);
  }

  for (const method of ["session/load", "session/resume"]) {
    const stream = createMuseUsageStream(); send(stream, "load", method, "saved");
    assert.equal(update(stream, "saved", counts(10000, 500, 1000)), undefined);
    stream.fromAdapter(rpc({ id: "load", result: {} }));
    assert.equal(update(stream, "saved", counts(10000, 500, 1000)), undefined, "idle history is not spend");
    send(stream, "p", "session/prompt", "saved");
    assert.deepEqual(update(stream, "saved", counts(10400, 650, 1300, 10)),
      { inputTokens: 90, outputTokens: 150, cachedReadTokens: 300, cachedWriteTokens: 10 });
    assert.deepEqual(finish(stream, "p", { inputTokens: 400, outputTokens: 150, cachedReadTokens: 300, cachedWriteTokens: 10 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); send(stream, "load", "session/load", "unknown");
    assert.equal(update(stream, "unknown", { promptTokens: null, outputTokens: null, totalTokens: null }), undefined);
    stream.fromAdapter(rpc({ id: "load", result: {} })); send(stream, "p", "session/prompt", "unknown");
    assert.equal(update(stream, "unknown", counts(10500, 900, 1200)), undefined, "unknown first resumed origin does not charge history");
    assert.deepEqual(finish(stream, "p", { inputTokens: 500, outputTokens: 100, cachedReadTokens: 200 }).increments,
      [{ inputTokens: 300, outputTokens: 100, cachedReadTokens: 200 }]);
    send(stream, "next", "session/prompt", "unknown");
    assert.deepEqual(update(stream, "unknown", counts(10600, 950, 1230)),
      { inputTokens: 70, outputTokens: 50, cachedReadTokens: 30, cachedWriteTokens: 0 });
  }

  for (const mode of ["fresh", "saved"]) {
    const stream = createMuseUsageStream();
    if (mode === "fresh") fresh(stream, "fallback");
    else update(stream, "fallback", counts(500, 100));
    send(stream, "p", "session/prompt", "fallback");
    assert.deepEqual(finish(stream, "p", { inputTokens: 100, outputTokens: 20 }).increments, [{ inputTokens: 100, outputTokens: 20 }]);
    send(stream, "q", "session/prompt", "fallback");
    const origin = mode === "fresh" ? 0 : 500, outputOrigin = mode === "fresh" ? 0 : 100;
    assert.deepEqual(update(stream, "fallback", counts(origin + 150, outputOrigin + 30)),
      { inputTokens: 50, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0 }, "final-only usage cannot be charged by the next update");
    assert.deepEqual(finish(stream, "q", { inputTokens: 50, outputTokens: 10 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "error"); send(stream, "p", "session/prompt", "error");
    const repeated = rpc({ id: "p", method: "session/prompt", params: { sessionId: "error" } });
    stream.toAdapter(repeated); // An outbound replay must not reset the active accounting.
    assert.deepEqual(update(stream, "error", counts(10, 2)), { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 });
    const failed = rpc({ id: "p", error: { code: -32603, message: "fixture failure" } });
    assert.deepEqual(stream.fromAdapter(failed), [failed]); assert.deepEqual(stream.fromAdapter(failed), [failed]);
    send(stream, "q", "session/prompt", "error");
    assert.deepEqual(update(stream, "error", counts(20, 4)), { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 });
    assert.deepEqual(finish(stream, "q", { inputTokens: 10, outputTokens: 2, thoughtTokens: 3 }, "cancelled").increments,
      [{ inputTokens: 0, outputTokens: 0, thoughtTokens: 3 }], "cancellation retains measured spend and settles reasoning once");
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "partial"); send(stream, "p", "session/prompt", "partial");
    assert.deepEqual(update(stream, "partial", { promptTokens: null, outputTokens: 5, totalTokens: null, cacheReadTokens: 3, cacheWriteTokens: -1 }),
      { outputTokens: 5, cachedReadTokens: 3 });
    assert.equal(update(stream, "partial", { promptTokens: "8", outputTokens: Number.MAX_SAFE_INTEGER + 1, totalTokens: null }), undefined);
    assert.deepEqual(finish(stream, "p", { inputTokens: null, outputTokens: 7, cachedReadTokens: 5, cachedWriteTokens: null }).increments,
      [{ outputTokens: 2, cachedReadTokens: 2 }], "missing buckets are not invented");
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "late-cache"); send(stream, "p", "session/prompt", "late-cache");
    assert.deepEqual(update(stream, "late-cache", { promptTokens: 100, outputTokens: 10 }), { inputTokens: 100, outputTokens: 10 });
    assert.equal(update(stream, "late-cache", { promptTokens: 100, outputTokens: 10, cacheReadTokens: 80 }), undefined,
      "a retrospective split is not new prompt spend");
    assert.deepEqual(finish(stream, "p", { inputTokens: 100, outputTokens: 10, cachedReadTokens: 80 }).increments, [],
      "terminal cache details cannot recount 80 tokens already included in input");
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "cache-introduction"); send(stream, "p", "session/prompt", "cache-introduction");
    assert.deepEqual(update(stream, "cache-introduction", { promptTokens: 100, outputTokens: 10 }), { inputTokens: 100, outputTokens: 10 });
    assert.deepEqual(update(stream, "cache-introduction", { promptTokens: 200, outputTokens: 20, cacheReadTokens: 80 }),
      { inputTokens: 20, outputTokens: 10, cachedReadTokens: 80 }, "new model spend can introduce a formerly-zero cache total");
    assert.deepEqual(finish(stream, "p", { inputTokens: 200, outputTokens: 20, cachedReadTokens: 80 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); send(stream, "load", "session/load", "saved-zero-cache");
    update(stream, "saved-zero-cache", { promptTokens: 1000, outputTokens: 200 });
    stream.fromAdapter(rpc({ id: "load", result: {} })); send(stream, "p", "session/prompt", "saved-zero-cache");
    assert.deepEqual(update(stream, "saved-zero-cache", { promptTokens: 1200, outputTokens: 240, cacheReadTokens: 80 }),
      { inputTokens: 120, outputTokens: 40, cachedReadTokens: 80 }, "wire-absent cache totals establish zero even for a resumed session");
    assert.deepEqual(finish(stream, "p", { inputTokens: 200, outputTokens: 40, cachedReadTokens: 80 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "late-input"); send(stream, "p", "session/prompt", "late-input");
    assert.deepEqual(update(stream, "late-input", { promptTokens: null, outputTokens: 5, cacheReadTokens: 3 }),
      { outputTokens: 5, cachedReadTokens: 3 });
    assert.deepEqual(update(stream, "late-input", { promptTokens: 10, outputTokens: 7, cacheReadTokens: 5 }),
      { inputTokens: 5, outputTokens: 2, cachedReadTokens: 2 }, "earlier cache-only spend cannot reappear as uncached input");
    assert.deepEqual(finish(stream, "p", { inputTokens: 10, outputTokens: 7, cachedReadTokens: 5 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); send(stream, "p", "session/prompt", "no-origin");
    assert.deepEqual(finish(stream, "p", { inputTokens: 100, outputTokens: 20 }).increments,
      [{ inputTokens: 100, outputTokens: 20 }], "a turn final is measured spend even without a session origin");
    send(stream, "q", "session/prompt", "no-origin");
    assert.equal(update(stream, "no-origin", counts(10000, 1000)), undefined, "a final alone cannot establish the resumed session's history");
    assert.deepEqual(finish(stream, "q", { inputTokens: 50, outputTokens: 10 }).increments,
      [{ inputTokens: 50, outputTokens: 10 }]);
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "regression"); send(stream, "p", "session/prompt", "regression");
    assert.deepEqual(update(stream, "regression", counts(100, 30, 10)), { inputTokens: 90, outputTokens: 30, cachedReadTokens: 10, cachedWriteTokens: 0 });
    assert.equal(update(stream, "regression", counts(10, 3, 1)), undefined);
    assert.deepEqual(update(stream, "regression", counts(20, 6, 2)), { inputTokens: 9, outputTokens: 3, cachedReadTokens: 1, cachedWriteTokens: 0 });
    assert.deepEqual(finish(stream, "p", { inputTokens: 120, outputTokens: 36, cachedReadTokens: 12 }).increments,
      [{ inputTokens: 9, outputTokens: 3, cachedReadTokens: 1 }]);
    send(stream, "q", "session/prompt", "regression");
    assert.deepEqual(update(stream, "regression", counts(30, 9, 3)), { inputTokens: 9, outputTokens: 3, cachedReadTokens: 1, cachedWriteTokens: 0 },
      "a terminal from the old origin cannot restore a regressed baseline");
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "a");
    send(stream, "load-b", "session/resume", "b"); update(stream, "b", counts(1000, 100));
    stream.fromAdapter(rpc({ id: "load-b", result: {} }));
    send(stream, "a-1", "session/prompt", "a"); send(stream, "b-1", "session/prompt", "b");
    assert.deepEqual(update(stream, "a", counts(10, 3)), { inputTokens: 10, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0 });
    assert.deepEqual(update(stream, "b", counts(1200, 150, 20)), { inputTokens: 180, outputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 0 });
    assert.deepEqual(finish(stream, "b-1", { inputTokens: 200, outputTokens: 50, cachedReadTokens: 20 }).increments, []);
    assert.deepEqual(finish(stream, "a-1", { inputTokens: 10, outputTokens: 3 }).increments, []);
  }

  {
    const stream = createMuseUsageStream(); fresh(stream, "overlap");
    send(stream, "a", "session/prompt", "overlap"); send(stream, "b", "session/prompt", "overlap");
    assert.equal(update(stream, "overlap", counts(100, 10)), undefined, "ambiguous cumulative updates are not assigned to a guessed owner");
    assert.deepEqual(finish(stream, "a", { inputTokens: 100, outputTokens: 10 }).increments, [{ inputTokens: 100, outputTokens: 10 }]);
    assert.deepEqual(update(stream, "overlap", counts(150, 15)), { inputTokens: 50, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 });
    assert.deepEqual(finish(stream, "b", { inputTokens: 50, outputTokens: 5 }).increments, []);
  }

  {
    const stream = createMuseUsageStream();
    for (const line of ["{", "null", "[]", "42", rpc({ id: null, method: "session/prompt", params: { sessionId: "s" } }), rpc({ id: 1, method: "other", params: {} })]) {
      assert.equal(stream.toAdapter(line), line); assert.deepEqual(stream.fromAdapter(line), [line]);
    }
    send(stream, "p", "session/prompt", "s");
    assert.equal(update(stream, "s", null), undefined);
    assert.deepEqual(finish(stream, "p", { outputTokens: 9, cachedReadTokens: null }).increments, [{ outputTokens: 9 }]);
    const native = rpc({ method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate: "tool_call", toolCallId: "compact-1", kind: "think", status: "in_progress", _meta: { contextCompaction: { version: 1 } },
    } } });
    assert.equal(JSON.parse(stream.fromAdapter(native)[0]).params.update.rawInput.compactionStatus, "in_progress");
  }
});
