/** ADR-327: an agent runtime enforces the limits the service sends at start (ORCHESTRA_RUNTIME_LIMITS) and with each turn. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeLimits, RUNTIME_LIMIT_DEFAULTS, turnLimits } from "../../integrations/acp/runtime-host/runtime-limits.js";
import { nativeShellTimeout } from "../../integrations/acp/runtime-host/shell-command-deadline.js";
import { configureIsolatedOpenCode, createOpenCodeConfig } from "../../integrations/acp/runtime-host/open-code-config.js";
import { withCodexMcpToolTimeouts } from "../../integrations/acp/runtime-host/acp-adapter-profiles.js";
import { RepeatedToolGuard } from "../../integrations/acp/runtime-host/repeated-tool-guard.js";
import { PROVIDER_ATTACHMENT_ENCODED_BYTES, encodedAttachmentBytes, loadPromptAttachments } from "../../integrations/acp/runtime-host/prompt-attachments.js";
import { generateImageToolResult } from "../../integrations/acp/managed-runtime/image-generation.mjs";
import { refreshGitUpstream } from "../../integrations/acp/managed-runtime/project-git-upstream.mjs";

const LIMITS = { shellCommandMs: 300_000, toolCallMs: 600_000, modelOutputTokens: 16_000, assumedContextWindowTokens: 100_000,
  imageToolMs: 215_000, gitUpstreamToolMs: 150_000 };

/** Run with this runtime's start limits, as the service sets them, and restore the environment afterwards. */
async function withRuntimeLimits(limits, run) {
  const previous = process.env.ORCHESTRA_RUNTIME_LIMITS;
  process.env.ORCHESTRA_RUNTIME_LIMITS = JSON.stringify(limits);
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.ORCHESTRA_RUNTIME_LIMITS;
    else process.env.ORCHESTRA_RUNTIME_LIMITS = previous;
  }
}

/** Record the delay of every timeout signal created while `run` executes. */
async function timeoutDelays(run) {
  const original = AbortSignal.timeout;
  const delays = [];
  AbortSignal.timeout = (ms) => { delays.push(ms); return original.call(AbortSignal, ms); };
  try {
    await run();
  } finally {
    AbortSignal.timeout = original;
  }
  return delays;
}

test("ADR-327/FR-RUNTIME-008: OpenCode and Codex take the shell, tool, output and context limits the runtime started with", async () => {
  assert.equal(runtimeLimits({}).customRequestRetries, 2);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ customRequestRetries: 0 }) }).customRequestRetries, 0);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ customRequestRetries: 7 }) }).customRequestRetries, 2);
  assert.equal(runtimeLimits({}).modelIdleMs, 600_000, "ADR-335: missing runtime limits allow ten minutes of quiet reasoning");
  assert.equal(runtimeLimits({}).compactionMs, 600_000, "FR-RUNTIME-008: compaction allows ten minutes too");
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: "not json" }).compactionMs, 600_000);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ compactionMs: 900_001 }) }).compactionMs, 600_000);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ compactionMs: 240_000 }) }).compactionMs, 240_000, "a custom deadline remains exact");
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: "not json" }).modelIdleMs, 600_000);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ modelIdleMs: 900_001 }) }).modelIdleMs, 600_000);
  assert.equal(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ modelIdleMs: 120_000 }) }).modelIdleMs, 120_000, "a saved override remains exact");
  const shell = { type: "tool_call", kind: "execute", rawInput: { command: "npm test" } };
  assert.equal(nativeShellTimeout(shell, true), RUNTIME_LIMIT_DEFAULTS.shellCommandMs);
  await withRuntimeLimits(LIMITS, async () => {
    assert.equal(nativeShellTimeout(shell, true), 300_000, "a command without its own timeout gets the person's");
    assert.equal(nativeShellTimeout({ ...shell, rawInput: { ...shell.rawInput, timeout: 5_000 } }, true), 5_000, "a command's own timeout wins");
    const config = createOpenCodeConfig({ provider: "ollama", model: "m:latest", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null });
    assert.deepEqual(config.mcp.timeout, { catalog: 600_000, execution: 610_000 });
    assert.deepEqual(config.providers.ollama.models["m:latest"].limit, { context: 100_000, output: 16_000 });
    const reported = createOpenCodeConfig({ provider: "ollama", model: "m:latest", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 2048 });
    assert.equal(reported.providers.ollama.models["m:latest"].limit.context, 2048, "a reported window still wins");
    const environment = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ORCHESTRA_RUNTIME_LIMITS: JSON.stringify(LIMITS) };
    configureIsolatedOpenCode(environment, tmpdir());
    const sent = JSON.parse(withCodexMcpToolTimeouts(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread/start",
      params: { cwd: "/w", config: { mcp_servers: { orchestra: { url: "http://127.0.0.1:1/mcp" }, own: { url: "http://x", tool_timeout_sec: 7 } } } } })));
    assert.deepEqual([sent.params.config.mcp_servers.orchestra.tool_timeout_sec, sent.params.config.mcp_servers.own.tool_timeout_sec], [610, 7]);
  });
  assert.equal(runtimeLimits().shellCommandMs, RUNTIME_LIMIT_DEFAULTS.shellCommandMs, "a runtime started without limits keeps the defaults");
});

test("ADR-327: the image and Git upstream tools wait as long as the service's timeouts allow", async () => {
  const okImage = async () => new Response(JSON.stringify({ path: "generated-images/image-00000000-0000-4000-8000-000000000000.png",
    digest: "a".repeat(64) }), { status: 200 });
  const imageInput = { prompt: "a lighthouse", requestKey: "image-1" };
  const imageOptions = { base: "http://127.0.0.1:1", token: "token", fetchImpl: okImage };
  assert.deepEqual(await timeoutDelays(() => generateImageToolResult(imageInput, imageOptions)), [140_000]);
  await withRuntimeLimits(LIMITS, async () => {
    assert.deepEqual(await timeoutDelays(() => generateImageToolResult(imageInput, imageOptions)), [215_000]);
    const command = { repositoryId: "repository-1", repositoryGeneration: 1, sourceRef: "refs/heads/main",
      expectedSourceCommit: "a".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh-1" };
    const delays = await timeoutDelays(() => refreshGitUpstream(command, { base: "http://127.0.0.1:1", token: "token",
      fetchImpl: async () => { throw new Error("offline"); } }).catch(() => undefined));
    assert.deepEqual(delays, [150_000], "the Git tool waits thirty seconds longer than the service's Git timeout");
  });
  await withRuntimeLimits({ imageToolMs: 1 }, async () => {
    assert.deepEqual(await timeoutDelays(() => generateImageToolResult(imageInput, imageOptions)), [140_000], "an out-of-range value keeps the default");
  });
});

test("P10ACPREVIEW-01: a provider-proxied turn refuses images that could not fit the provider request", () => {
  const descriptor = byteLength => ({ relativePath: "a.png", mediaType: "image/png", byteLength, contentDigest: `sha256:${"0".repeat(64)}` });
  assert.equal(encodedAttachmentBytes(undefined), 0);
  assert.equal(encodedAttachmentBytes([descriptor(3), descriptor(4)]), 4 + 8, "base64 size, padded to whole groups");
  // A 9 MiB screenshot fits beside the conversation; a 10 MiB one would fill most of the 16 MiB request.
  assert.ok(encodedAttachmentBytes([descriptor(9 * 1024 * 1024)]) <= PROVIDER_ATTACHMENT_ENCODED_BYTES);
  assert.ok(encodedAttachmentBytes([descriptor(10 * 1024 * 1024)]) > PROVIDER_ATTACHMENT_ENCODED_BYTES);
  const host = readFileSync(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8").replace(/\r\n/gu, "\n");
  assert.match(host, /encodedAttachmentBytes\(params\.attachments\) > PROVIDER_ATTACHMENT_ENCODED_BYTES\) \{\n\s*throw codedError\("ACP_RUNTIME_PROMPT_ATTACHMENTS_TOO_LARGE"\)/u,
    "the host refuses such a turn before it starts, with the existing typed size error");
});

test("ADR-327: a turn's limits bound its attachments and the identical reads that stop a loop", async () => {
  const limits = turnLimits({ attachmentCount: 2, attachmentBytes: 1_048_576, attachmentTotalBytes: 10_485_760, repeatedReads: 3 });
  const root = await mkdtemp(join(tmpdir(), "orchestra-turn-limits-"));
  try {
    await writeFile(join(root, "a.png"), "png");
    const descriptor = (relativePath, byteLength = 3) => ({ relativePath, mediaType: "image/png", byteLength, contentDigest: `sha256:${"0".repeat(64)}` });
    await assert.rejects(loadPromptAttachments(root, [descriptor("a.png"), descriptor("b.png"), descriptor("c.png")], limits),
      /ACP_RUNTIME_PROMPT_ATTACHMENTS_INVALID/u, "more files than the turn allows");
    await assert.rejects(loadPromptAttachments(root, [descriptor("a.png", 1_048_577)], limits),
      /ACP_RUNTIME_PROMPT_ATTACHMENT_INVALID/u, "a file larger than the turn allows");
    // Ten files pass the count check at the defaults and are refused at a count of two.
    const ten = Array.from({ length: 10 }, (_, index) => descriptor(`f${index}.png`));
    await assert.rejects(loadPromptAttachments(root, ten), /ACP_RUNTIME_PROMPT_ATTACHMENT_UNAVAILABLE/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  // A read counts once it completes, as in acp-loop-fences.test.mjs.
  const read = (id, status) => ({ type: "tool_call", toolCallId: id, kind: "read", title: "read", rawInput: { file: "private-path" }, status });
  const guard = new RepeatedToolGuard(limits.repeatedReads);
  const stops = [];
  for (let index = 1; index <= 4; index += 1) {
    guard.observe(read(`r${index}`, "in_progress"));
    stops.push(guard.observe(read(`r${index}`, "completed")));
  }
  assert.equal(guard.limit, 3);
  assert.equal(stops.indexOf(true), 2, "the third identical read stops the loop");
  assert.equal(new RepeatedToolGuard(1).limit, 6, "a limit below two keeps the default");
});
