/** Generated Chat Completions fixtures for outbound image compaction. No files, accounts or provider are involved. */
import assert from "node:assert/strict";
import test from "node:test";
import { compactProviderMedia } from "../../integrations/acp/runtime-host/provider-media-context.js";

const encode = messages => Buffer.from(JSON.stringify({ model: "fixture", messages, stream: true }));
const image = (bytes = 2048, fill = "A") => ({
  type: "image_url", image_url: { url: "data:image/png;base64," + fill.repeat(bytes) },
});
const text = value => ({ type: "text", text: value });
const screenshot = "mcp_bundled_playwright_browser_take_screenshot";

// Captured shape from the pinned CLI with a synthetic local MCP server. Parallel
// calls produce multiple text responses and a single user-shaped image array.
function captures(id, images, tool = screenshot) {
  const calls = images.map((_, index) => ({
    id: id + index, type: "function", function: { name: tool, arguments: "{}" },
  }));
  return [
    { role: "assistant", content: null, tool_calls: calls },
    ...calls.map(call => ({
      role: "tool", tool_call_id: call.id, content: tool === "read" ? "Image read successfully" : "Saved screenshot.",
    })),
    { role: "user", content: images },
  ];
}

function unchanged(body, limit = 1024) {
  const result = compactProviderMedia(body, limit);
  assert.equal(result.removedImages, 0);
  assert.equal(result.body, body);
}

test("trims the oldest images at three quarters of the byte limit and stops near half", () => {
  const messages = Array.from({ length: 8 }, (_, index) => ({
    role: "tool", tool_call_id: "capture-" + index,
    content: [text("Record " + index), image(2048, String(index))],
  }));
  const body = encode(messages);
  const limit = Math.floor(body.length / 0.75);
  unchanged(body, limit + 1);
  const { body: reduced, removedImages } = compactProviderMedia(body, limit);
  assert.equal(removedImages, 3);
  assert.ok(reduced.length <= limit / 2);
  const sent = JSON.parse(reduced);
  assert.equal(sent.model, "fixture");
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.messages.slice(3), messages.slice(3));
  for (let i = 0; i < 3; i++) {
    const result = sent.messages[i];
    assert.equal(result.tool_call_id, messages[i].tool_call_id);
    assert.deepEqual(result.content[0], messages[i].content[0]);
    assert.match(result.content[1].text, /tool image omitted/);
  }
  assert.deepEqual(body, encode(messages));
  unchanged(reduced, limit);
});

test("recognizes OpenCode capture groups without changing tool calls or the newest evidence", () => {
  const messages = [
    { role: "system", content: "Keep tool receipts." },
    { role: "user", content: [text("Verify"), image(256)] },
    ...captures("browser", [image(), image()]),
    ...captures("reader", [image()], "read"),
    ...captures("devtools", [image()], "mcp_bundled_chrome_devtools_take_screenshot"),
    ...captures("latest", [image(512), image(512)]),
  ];
  const body = encode(messages);
  const { body: reduced, removedImages } = compactProviderMedia(body, 4096);
  assert.equal(removedImages, 4);
  assert.ok(reduced.length < 4096);
  const sent = JSON.parse(reduced).messages;
  for (const [i, message] of messages.entries()) {
    if (message.role === "user" && [5, 8, 11].includes(i)) {
      assert.equal(sent[i].content.length, message.content.length);
      assert.ok(sent[i].content.every(part => part.type === "text"));
    } else assert.deepEqual(sent[i], message);
  }
  assert.deepEqual(body, encode(messages));
});

test("protects uploads, other roles, unrelated calls, ambiguous exchanges and remote URLs", () => {
  const remote = { type: "image_url", image_url: { url: "https://example.invalid/example.png" } };
  const unrelated = captures("test", [image()], "other_take_screenshot");
  const mismatch = captures("mismatch", [image()]);
  mismatch[1].tool_call_id = "wrong";
  const partial = captures("partial", [image()]);
  partial[2].content.push(image());
  const annotated = captures("annotated", [image()]);
  annotated[2].name = "human";
  const textUpload = captures("upload", [image()]);
  textUpload[2].content.unshift(text("Use this"));
  const read = captures("read", [image()], "read");
  read[1].content = "Read a text file";
  const failed = captures("failed", [image()]);
  failed[1].content = '{"error":{"type":"permission.denied"}}';
  const mixed = captures("mixed", [image(), image()]);
  mixed[0].tool_calls[1].function.name = "file_metadata";
  mixed.at(-1).content.pop();
  const decorated = captures("decorated", [image()]);
  decorated[1].isError = true;
  const messages = [
    ...["system", "developer", "user", "assistant"].map(role => ({ role, content: [image()] })),
    { role: "tool", content: [remote, text("data:image/png;base64," + "Y".repeat(2048))] },
    ...unrelated, ...mismatch, ...partial, ...annotated, ...textUpload, ...read, ...failed, ...mixed, ...decorated,
    ...captures("last", [image(4096)]),
    { role: "user", content: [image()] },
  ];
  unchanged(encode(messages));
});

test("an oversized newest image stays intact for the caller's size guard", () => {
  const messages = [
    ...captures("first", [image()]),
    ...captures("last", [image(4096)]),
  ];
  const { body, removedImages } = compactProviderMedia(encode(messages), 1024);
  assert.equal(removedImages, 1);
  assert.ok(body.length > 1024);
  assert.deepEqual(JSON.parse(body).messages.at(-1), messages.at(-1));
});

test("does not rewrite invalid, non-chat or image-free inputs", () => {
  unchanged(undefined);
  unchanged(Buffer.from("bad " + JSON.stringify(image())));
  unchanged(Buffer.from(JSON.stringify({ messages: image() })));
  unchanged(encode([{ role: "tool", content: "Y".repeat(4096) }]));
  const body = encode([...captures("old", [image()]), ...captures("current", [image()])]);
  body[body.indexOf("fixture")] = 255;
  unchanged(body);
});
