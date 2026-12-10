// Verifies provisioning observations retain bounded turn facts while excluding prompts, output and credentials.
import assert from "node:assert/strict";
import test from "node:test";
import { turnObservation } from "./p10-provisioning-turn-observation.mjs";

test("PM-125: score only the final logical JSON message, never intermediate commentary", () => {
  const observation = turnObservation();
  for (const event of [
    { type: "text_delta", stream: "output", messageId: "intro", text: "Retrieving current Jira." },
    { type: "text_delta", stream: "thought", messageId: "private", text: "private" },
    { type: "text_delta", stream: "output", messageId: "final", text: '{"kind":' },
    { type: "text_delta", stream: "output", messageId: "final", text: '"conversation","reply":"done"}' },
  ]) observation.observe(event);
  assert.deepEqual(JSON.parse(observation.result().finalMessage), { kind: "conversation", reply: "done" });
});

test("PM-125: missing message IDs retain the production concatenation fallback", () => {
  const observation = turnObservation();
  observation.observe({ type: "text_delta", stream: "output", text: "one" });
  observation.observe({ type: "text_delta", stream: "output", text: "two" });
  assert.equal(observation.result().finalMessage, "onetwo");
});

test("PM-125: named groups supersede ungrouped content; empty or thought messages cannot replace final output", () => {
  const observation = turnObservation();
  for (const event of [
    { type: "text_delta", stream: "output", text: "preamble" },
    { type: "text_delta", stream: "output", messageId: "result", text: "result" },
    { type: "text_delta", stream: "output", messageId: "empty", text: "" },
    { type: "text_delta", stream: "thought", messageId: "private", text: "private" },
  ]) observation.observe(event);
  assert.equal(observation.result().finalMessage, "result");
});

test("PM-125: count unique tool calls, not status updates, without storing arguments or output", () => {
  const observation = turnObservation();
  observation.observe({ type: "tool_call", toolCallId: "1", title: "orchestra-notify_completion", rawInput: { secret: "not retained" } });
  observation.observe({ type: "tool_call", toolCallId: "1", title: "tool call", rawOutput: "not retained" });
  assert.deepEqual(observation.result(), { finalMessage: "", toolCalls: 1, toolNames: ["orchestra-notify_completion"] });
});
