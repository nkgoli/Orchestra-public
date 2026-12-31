/** Offline ACP provider probe contract, including opt-in, evidence and interrupted execution. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { loadPromptAttachments } from "../../integrations/acp/runtime-host/prompt-attachments.js";
import { checkCapabilities } from "../../service/src/infrastructure/runtime/provider-capability-probe.ts";

test("the command stays offline unless both opt-ins and one exact provider and model are present", () => {
  const entry = resolve(import.meta.dirname, "../../app/src-tauri/scripts/check-provider.mjs");
  const selection = ["--provider", "codex", "--model", "fixture"];
  for (const [env, args, status] of [
    ["1", selection, 0],
    ["", ["--live", ...selection], 2],
    ["1", ["--live", "--provider", "codex"], 2],
    ["1", ["--live", "--provider", "unknown", "--model", "fixture"], 2],
  ]) {
    const child = spawnSync(process.execPath, [entry, ...args], {
      encoding: "utf8",
      env: { ...process.env, LIVE_PROVIDER_TESTS: env },
      timeout: 5000,
    });
    assert.equal(child.status, status);
    if (status === 0) assert.equal(JSON.parse(child.stdout).turnsRequested, 0);
    else assert.match(JSON.parse(child.stdout).reason, /LIVE_PROVIDER_TESTS/);
  }
});

// Recover the answer from the bytes delivered by the actual host attachment loader.
async function decodeGrid(cwd, attachments) {
  const [image] = await loadPromptAttachments(cwd, attachments);
  const png = Buffer.from(image.data, "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const offset = png.indexOf("IDAT");
  const pixels = inflateSync(png.subarray(offset + 4, offset + 4 + png.readUInt32BE(offset - 4)));
  return Array.from({ length: 16 }, (_, i) => {
    const px = pixels[(40 + Math.floor(i / 4) * 80) * 321 + 41 + (i % 4) * 80];
    assert.ok(px === 0 || px === 255);
    return px ? "1" : "0";
  }).join("");
}

// The fake speaks the exact lease protocol, with fresh event queues and no access to expected answers.
async function simulate(t, options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "provider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = [],
    prompts = [],
    modes = [],
    closed = [],
    persisted = [];
  let code;
  const start = async (cwd, access) => {
    const id = modes.push(access);
    const events = [];
    return {
      async close() {
        closed.push(id);
      },
      client: {
        async request(method, params) {
          const { sessionKey, requestId } = params;
          if (method === "session.start") {
            sessions.push(params);
            if (id === 2 && options.missingSession)
              throw Object.assign(new Error("private session metadata"), {
                reasonCode: "TASK_RETRY_CONTEXT_UNAVAILABLE",
              });
            return { sessionKey, backend: "acpx" };
          }
          if (method === "session.close") {
            persisted.push(!params.discardPersistentState);
            return { sessionKey, closed: true };
          }
          assert.equal(method, "turn.start");
          prompts.push(params);
          const frame = (data) => events.push({ kind: "event", payload: { sessionKey, requestId, ...data } });
          const event = (event) => frame({ kind: "turn.event", event });
          const tool = { type: "tool_call", status: "completed", toolCallId: "read-file" };
          const output = { type: "text_delta", stream: "output" };
          if (id === 1) {
            code = params.text.match(/session code ([a-f0-9]{32})/)[1];
            const token = await readFile(join(cwd, "challenge.txt"), "utf8");
            frame({ kind: "turn.event", requestId: "earlier", event: tool });
            frame({ kind: "turn.event", replayed: true, event: tool });
            event({ ...output, text: token, stream: "thought" });
            if (options.auth) {
              frame({ kind: "turn.failure", code: "AUTHENTICATION_REQUIRED", message: "sensitive" });
            } else if (!options.disconnected) {
              event({ ...tool, status: options.noReceipt ? "failed" : "completed" });
              if (!options.noEdit) await writeFile(join(cwd, "result.txt"), token);
              event({ ...output, text: options.claimOnly ? "I did everything" : token });
            }
          } else if (id === 2) {
            if (options.usedTools) event(tool);
            event({ ...output, text: code.slice(0, 10) });
            event({ ...output, text: code.slice(10) });
          } else {
            if (options.usedTools) event(tool);
            event({ ...output, text: await decodeGrid(cwd, params.attachments) });
          }
          if (!options.disconnected) frame({ kind: "turn.result", result: { status: "completed" } });
          return { requestId, status: "accepted" };
        },
        async *events() {
          yield* events;
        },
      },
    };
  };
  const result = await checkCapabilities({
    root,
    start,
    modelPreference: "fixture-model",
    imageInput: options.imageInput,
  });
  assert.doesNotMatch(JSON.stringify(result), /sensitive|private session metadata|[a-f0-9]{32}/);
  assert.deepEqual(
    closed,
    modes.map((_, i) => i + 1),
  );
  return { sessions, prompts, modes, result, code, persisted };
}

test("verifies observed tools, the actual edit, a resumed conversation and an image-only response", async (t) => {
  const { result, modes, sessions, prompts, code, persisted } = await simulate(t);
  assert.deepEqual(result, {
    tools: "verified",
    editing: "verified",
    resume: "verified",
    vision: "verified",
    turnsRequested: 3,
  });
  assert.deepEqual(modes, ["readWrite", "readWrite", "readOnly"]);
  assert.deepEqual(persisted, [true, false, false]);
  assert.deepEqual(sessions[1], { ...sessions[0], requireExisting: true });
  assert.ok(sessions.every((item) => item.model === "fixture-model"));
  assert.equal(prompts[1].text.includes(code), false);
  assert.notEqual(sessions[2].sessionKey, sessions[0].sessionKey);
  assert.notEqual(sessions[2].cwd, sessions[0].cwd);
});

test("never credits self reports, replayed events, failed tools or reasoning-only answers", async (t) => {
  const { result } = await simulate(t, { noReceipt: true, noEdit: true, claimOnly: true, usedTools: true });
  assert.deepEqual(result, {
    tools: "unproven",
    editing: "unproven",
    resume: "unproven",
    vision: "unproven",
    turnsRequested: 3,
  });
  assert.equal((await simulate(t, { noReceipt: true })).result.tools, "unproven");
  assert.equal((await simulate(t, { noEdit: true, claimOnly: true })).result.tools, "unproven");
});

test("reading a token does not prove editing and unavailable image input skips the visual turn", async (t) => {
  const { result } = await simulate(t, { noEdit: true, imageInput: false });
  assert.deepEqual(result, {
    tools: "verified",
    editing: "unproven",
    resume: "verified",
    vision: "notAdvertised",
    turnsRequested: 2,
  });
});

test("missing conversation never starts another fresh turn", async (t) => {
  const { result } = await simulate(t, { missingSession: true });
  assert.equal(result.turnsRequested, 1);
  assert.equal(result.stoppedAt, "resume");
  assert.equal(result.reason, "sessionUnavailable");
  assert.equal(result.resume, "untested");
  assert.equal(result.editing, "verified");
});

test("auth failure and disconnect close the lease without replaying uncertain work", async (t) => {
  for (const option of ["auth", "disconnected"]) {
    const { result } = await simulate(t, { [option]: true });
    assert.equal(result.turnsRequested, 1);
    assert.equal(result.stoppedAt, "workspace");
    assert.equal(result.tools, "untested");
    assert.equal(result.reason, option === "auth" ? "signInRequired" : "disconnected");
  }
});
