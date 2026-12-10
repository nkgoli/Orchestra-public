/** FR-RUNTIME-003/008, ADR-396: pinned Muse compaction cards retain their content and terminal truth through normalization. */
import assert from "node:assert/strict";
import test from "node:test";
import { withMuseCompactionUpdate } from "../../integrations/acp/runtime-host/muse-compaction.js";

/** Matches muse-acp 0.12.1 src/fold.rs compaction_line: think-kind cards with versioned provenance. */
function compaction(update = {}, params = {}, message = {}) {
  return { jsonrpc: "2.0", method: "session/update", ...message,
    params: { sessionId: "msp-session-1", ...params, update: {
      sessionUpdate: "tool_call", toolCallId: "compact-item-1", title: "Compact conversation", kind: "think", status: "in_progress",
      _meta: { contextCompaction: { version: 1 } }, ...update,
    } },
  };
}

function unchanged(frame) {
  const line = typeof frame === "string" ? frame : `  ${JSON.stringify(frame)}  `;
  assert.equal(withMuseCompactionUpdate(line), line);
}

test("FR-RUNTIME-003/008: Muse compaction lifecycle retains native cards and ignores malformed or unrelated traffic", () => {
  for (const [status, expected] of [["pending", "in_progress"], ["in_progress", "in_progress"], ["completed", "completed"], ["failed", "failed"]]) {
    for (const sessionUpdate of ["tool_call", "tool_call_update"]) {
      const frame = compaction({ sessionUpdate, status,
        content: [{ type: "content", content: { type: "text", text: "Context compacted (12000 → 8000 tokens)" } }],
        _meta: { contextCompaction: { version: 1 }, retained: { observation: true } },
        rawInput: { retained: { argument: "unchanged" }, orchestraRuntimePhase: "previous", compactionStatus: "previous" },
      }, { retained: true }, { id: "native-observation", _meta: { retained: true } });
      const before = structuredClone(frame);
      const normalized = JSON.parse(withMuseCompactionUpdate(JSON.stringify(frame)));
      assert.deepEqual(normalized, { ...before, params: { ...before.params, update: { ...before.params.update,
        rawInput: { retained: { argument: "unchanged" }, orchestraRuntimePhase: "compaction", compactionStatus: expected },
      } } });
      assert.deepEqual(frame, before);
      assert.deepEqual(JSON.parse(withMuseCompactionUpdate(JSON.stringify(normalized))), normalized, "repeated normalization is idempotent");
    }
  }

  // The adapter maps MSP cancellation to failed and describes it in the card.
  // Both failure and cancellation release supervision without inventing typed facts.
  const cancelled = compaction({ sessionUpdate: "tool_call_update", status: "failed",
    content: [{ type: "content", content: { type: "text", text: "Compaction cancelled: user interrupted" } }],
  });
  const normalizedCancellation = JSON.parse(withMuseCompactionUpdate(JSON.stringify(cancelled)));
  assert.equal(normalizedCancellation.params.update.rawInput.compactionStatus, "failed");
  assert.deepEqual(normalizedCancellation.params.update.content, cancelled.params.update.content);

  for (const frame of [
    "not json", "{", "null", "[]", "42", '"session/update"',
    compaction({}, {}, { method: "other/update" }),
    compaction({}, {}, { jsonrpc: "1.0" }),
    { jsonrpc: "2.0", method: "session/update" },
    { jsonrpc: "2.0", method: "session/update", params: [] },
    { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: null } },
    { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: [] } },
    compaction({}, { sessionId: " " }),
    compaction({}, { sessionId: 1 }),
    compaction({ sessionUpdate: "agent_message_chunk" }),
    compaction({ sessionUpdate: "compaction_update" }),
    compaction({ toolCallId: "" }),
    compaction({ toolCallId: " " }),
    compaction({ toolCallId: 1 }),
    compaction({ status: "cancelled" }), // Not a legal ACP tool status; the pin emits failed instead.
    compaction({ status: "unknown" }),
    compaction({ status: null }),
    compaction({ status: {} }),
    compaction({ status: { toString: {} } }),
    compaction({ status: [] }),
    compaction({ _meta: undefined }),
    compaction({ _meta: [] }),
    compaction({ _meta: { contextCompaction: [] } }),
    compaction({ _meta: { contextCompaction: { version: "1" } } }),
    compaction({ _meta: { contextCompaction: { version: 2 } } }),
    compaction({ _meta: { contextCompaction: { version: true } } }),
    compaction({ rawInput: "malformed" }),
    compaction({ rawInput: null }),
    compaction({ rawInput: [] }),
  ]) unchanged(frame);

  const ordinaryTool = compaction({ title: "Compact conversation", _meta: { other: true } });
  unchanged(ordinaryTool); // A title or content string grants no compaction provenance.
});
