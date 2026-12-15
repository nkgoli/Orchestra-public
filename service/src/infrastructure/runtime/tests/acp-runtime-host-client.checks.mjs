/** Checks retained ACP conversations, preparation diagnostics, frame limits, and failed-pipe cleanup. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from "../../../../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { projectRuntimeActivityEvent } from "../../../../../integrations/acp/runtime-host/activity-event.js";
import {
  StdioAcpRuntimeHostClient,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import {
  SessionPreparationFailure, withSessionPreparationDiagnostics,
} from "../../../../../integrations/acp/runtime-host/session-preparation-diagnostics.js";
import { applyOrReplaceSessionPreferences, retainedConversationOptions } from "../../../../../integrations/acp/runtime-host/session-preferences.js";
import { MCP_TRACE_REASONS, McpCallTraceReceiver, parseMcpCallTrace } from "../../../../dist/infrastructure/runtime/mcp-call-trace.js";
import { MCP_TRACE_REASONS as NATIVE_MCP_TRACE_REASONS } from "../../../../../integrations/acp/runtime-host/mcp-call-trace.js";

/** Uses a scripted provider process for session reload and fake children for transport failure and shutdown cases. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008: retained retry history is loaded or explicitly unavailable", async (t) => {
    // Loads the persisted fixture state used by this contract case.
    assert.deepEqual(await retainedConversationOptions({ /** Loads the persisted fixture state used by this contract case. */ load() { throw new Error("fresh sessions do not load history"); } }, "fresh", false), {});
    // Loads the persisted fixture state used by this contract case.
    const store = { /** Loads the persisted fixture state used by this contract case. */ async load(key) { assert.equal(key, "conversation"); return { acpSessionId: "provider-session" }; } };
    assert.deepEqual(await retainedConversationOptions(store, "conversation", true), { resumeSessionId: "provider-session", requireExisting: true });
    for (const record of [undefined, {}, { acpSessionId: "provider-session", acpx: { reset_on_next_ensure: true } }]) {
      await assert.rejects(retainedConversationOptions({ load: async () => record }, "conversation", true),
        { code: "TASK_RETRY_CONTEXT_UNAVAILABLE" });
    }
    let replacements = 0;
    const preferenceFailure = Object.assign(new Error("current preferences unavailable"), { code: "CONFIGURATION_INVALID" });
    await assert.rejects(applyOrReplaceSessionPreferences({
      // Returns the fixture session status observed by the runtime.
      async getStatus() { throw preferenceFailure; },
      // Releases the fixture session or runtime at this lifecycle boundary.
      async close() { replacements += 1; },
      // Creates or reuses the fixture's provider session identity.
      async ensureSession() { replacements += 1; },
    }, { sessionKey: "conversation" }, { requireExisting: true, resumeSessionId: "provider-session" }, {}),
      error => error === preferenceFailure);
    assert.equal(replacements, 0, "preference repair must not delete retained Task history");
    const root = await mkdtemp(join(tmpdir(), "orchestra-retry-history-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const trace = join(root, "fixture-methods.txt");
    const sessionStore = createRuntimeStore({ stateDir: join(root, "sessions") });
    const configuration = { cwd: root, sessionStore,
      agentRegistry: createAgentRegistry({ overrides: { claude: [process.execPath,
        fileURLToPath(new URL("../../../../../testkit/src/fake-acp-provider-process.mjs", import.meta.url)), trace] } }),
      permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 10_000 };
    const movedCwd = join(root, "moved-workspace");
    await mkdir(movedCwd);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cwd = attempt === 2 ? movedCwd : root;
      const runtime = createAcpRuntime({ ...configuration, cwd });
      let handle;
      try {
        handle = await runtime.ensureSession({ sessionKey: "retained-task", agent: "claude", mode: "persistent", cwd,
          ...await retainedConversationOptions(sessionStore, "retained-task", attempt === 1,
            attempt === 2 ? { previousCwd: root, currentCwd: movedCwd } : undefined) });
        await runtime.getStatus({ handle });
        assert.equal(handle.backendSessionId, "fixture-provider-session");
        const turn = runtime.startTurn({ handle, text: "Return the scripted fixture only.", requestId: `fixture-${attempt}` });
        const events = [];
        for await (const event of turn.events) events.push(event);
        assert.equal((await turn.result).status, "completed");
        assert.ok(events.some(event => event.type === "text_delta" && event.text === "fixture-complete"));
      } finally { if (handle) await runtime.close({ handle, reason: "fixture-attempt-finished" }); }
    }
    const methods = (await readFile(trace, "utf8")).trim().split(/\r?\n/u);
    assert.equal(methods.filter(method => method === "session/new").length, 1);
    assert.equal(methods.filter(method => method === "session/load").length, 2, "retry and owned-folder move both load exact provider history");
    assert.equal((await sessionStore.load("retained-task")).cwd, movedCwd);
  });

  /** Simulates host replies and a process that exits only after forced termination. */
  class FakeChild extends EventEmitter {

    /** Creates observable pipes and schedules successful replies to written request frames. */
    constructor() {
      super();
      this.exitCode = null;
      this.signalCode = null;
      this.killSignals = [];
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      this.stdin = Object.assign(new EventEmitter(), {
        write: (frame, _encoding, callback) => {
          callback(undefined);
          const request = JSON.parse(frame);

          queueMicrotask(() => {
            this.stdout.emit("data", Buffer.from(`${JSON.stringify({
              protocolVersion: "orchestra.acp-runtime-host.v1",
              kind: "response",
              id: request.id,
              ok: true,
              result: { closing: true },
            })}\n`, "utf8"));
          });
        },

        // Ends the scripted transport response.
        end() {},
      });
    }

    /** Records termination signals and emits close only for the forced-exit signal. */
    kill(signal) {
      this.killSignals.push(signal);
      if (signal === "SIGKILL") {

        queueMicrotask(() => {
          this.signalCode = signal;
          this.emit("close", null, signal);
        });
      }
      return true;
    }
  }
  await assertContractCase("P10MCPSTOPCAUSE-01/NFR-SUP-001: private trace frames cannot become model events, private logs or transport failures", async () => {
    assert.deepEqual(MCP_TRACE_REASONS, NATIVE_MCP_TRACE_REASONS, "native and service diagnostic vocabularies stay identical");
    const note = { callId: "00000000-0000-4000-8000-000000000001", stage: "started", boundary: "mcpServer", outcome: "started",
      reasonCode: "MCP_CALL_STARTED", delivery: "notDispatched", durationMs: 0, deadlineMs: 120000 };
    assert.deepEqual(parseMcpCallTrace(note), note);
    for (const invalid of [null, {}, { ...note, private: "secret-canary" }, { ...note, callId: "https://private.invalid/key" },
      { ...note, reasonCode: "MCP_SECRET_CANARY" }, { ...note, boundary: "C:/private" }, { ...note, durationMs: NaN },
      { ...note, deadlineMs: Infinity }, { ...note, durationMs: -1 }, { ...note, durationMs: 86400001 },
      { ...note, stage: { toString: () => "started" } }, { ...note, outcome: "provider-private-status" }])
      assert.equal(parseMcpCallTrace(invalid), undefined);
    const child = new FakeChild(), observed = [];
    const client = new StdioAcpRuntimeHostClient({ executable: process.execPath, runtimeEntry: "runtime-host.js", agent: "codex",
      stateDir: "state", cwd: ".", environment: {}, workspaceAccess: "readOnly", onDiagnostic(value) {
        observed.push(value); if (value.stage === "started") throw new Error("diagnostic sink failed");
      }, spawnProcess(_program, _args, options) { assert.equal(options.env.ORCHESTRA_MCP_CALL_TRACING, "1"); return child; } });
    const emit = value => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1", ...value })}\n`));
    try {
      emit({ kind: "runtime.diagnostic", note: { ...note, private: "secret-canary https://private.invalid" } });
      emit({ kind: "runtime.diagnostic", note, private: "secret-canary" });
      emit({ kind: "runtime.diagnostic", note }); emit({ kind: "runtime.diagnostic", note });
      emit({ kind: "turn.result", sessionKey: "session:one", requestId: "turn:one", result: { status: "completed" } });
      const stopped = { ...note, stage: "stopped", outcome: "cancelled", reasonCode: "MCP_TURN_STOPPED", delivery: "unknown", durationMs: 50 };
      emit({ kind: "runtime.diagnostic", note: stopped });
      assert.deepEqual(await client.request("health", {}), { closing: true }, "sink rejection never changes a model control response");
      const events = client.events()[Symbol.asyncIterator]();
      assert.equal((await events.next()).value.payload.kind, "turn.result");
      assert.equal(client.terminalFailure, undefined, "valid, invalid and late trace frames never latch a transport failure");
      child.exitCode = 0; await client.close(); child.emit("close", 0, null);
      assert.equal((await events.next()).value.kind, "disconnected", "only the original terminal event and ordinary close reach model consumers");
      assert.deepEqual(observed, [note, stopped], "late-after-terminal notes survive and replay duplicates are suppressed");
      assert.doesNotMatch(JSON.stringify(observed), /secret-canary|private.invalid/);
      await events.return();
    } finally { child.exitCode = 0; await client.close(); }
    let release;
    const held = new Promise(resolve => { release = resolve; }), writes = [];
    const receiver = new McpCallTraceReceiver(async value => { writes.push(value); await held; });
    for (let index = 0; index < 300; index++) receiver.observe({ ...note,
      callId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}` });
    await Promise.resolve();
    assert.equal(writes.length, 64, "blocked diagnostic storage has a fixed independent in-flight bound");
    release();
    const snapshots = [], replay = new McpCallTraceReceiver(value => { snapshots.push(value); });
    replay.snapshot({ cursor: 500, entries: [{ sequence: 499, note }, { sequence: 500, note: { ...note, stage: "stopped", reasonCode: "MCP_PROTOCOL_CANCELLED", outcome: "cancelled" } }] });
    replay.snapshot({ cursor: 500, entries: [{ sequence: 499, note }] });
    replay.snapshot({ cursor: 501, entries: [{ sequence: 501, note: { ...note, private: "secret" } }] });
    replay.snapshot({ cursor: 999, entries: [], private: "secret" });
    await Promise.resolve();
    assert.equal(replay.cursor, 501, "private ring gaps and invalid individual notes cannot change execution replay or loop forever");
    assert.equal(snapshots.length, 2);
  });
  await assertContractCase("NFR-SUP-001/FR-RUNTIME-003: preparation failures preserve only closed stage and recovery reasons", async () => {
    const canary = "secret-canary https://private.invalid C:\\private\\file";
    const missing = Object.assign(new Error(canary), { detailCode: "SESSION_RESUME_REQUIRED",
      cause: Object.assign(new Error(canary), { code: -32603,
        data: { message: `no rollout found for thread ${canary}` } }) });
    const options = { sessionKey: "session:1", agent: "codex", mode: "persistent", cwd: "/workspace" };
    const handle = { sessionKey: "session:1", acpxRecordId: "session:1" };
    const record = { schema: "acpx.session.v1", acpxRecordId: "session:1", cwd: "/workspace",
      lastSeq: 0, messages: [{ Agent: { content: [{ ToolUse: { id: canary } }], tool_results: {} } }],
      cumulative_token_usage: {}, request_token_usage: {} };
    let storeReads = 0;
    // Returns the fixture session status observed by the runtime.
    const runtime = { /** Returns the fixture session status observed by the runtime. */ async getStatus() { throw missing; },
      // An explicit model is applied before reading the model's control inventory.
      async setConfigOption({ key, value }) { assert.equal(key, "model"); assert.equal(value, "gpt-6-astra"); },

      // Releases the fixture session or runtime at this lifecycle boundary.
      async close() { assert.fail("diagnostics cannot close a nonempty session"); },

      // Creates or reuses the fixture's provider session identity.
      async ensureSession() { assert.fail("diagnostics cannot retry or replace a nonempty session"); } };
    const variants = [
      ["ensure", missing, undefined, "ACP_SESSION_ENSURE_MISSING_ROLLOUT"],
      ["preferences", missing, "record", "ACP_SESSION_PREFERENCES_MISSING_ROLLOUT_RECORD_NOT_UNSUBMITTED"],
      ["preferences", Object.assign(new Error(canary), { detailCode: "SESSION_RESUME_REQUIRED" }), undefined,
        "ACP_SESSION_PREFERENCES_RESUME_REQUIRED"],
      ["preferences", Object.assign(new Error(canary), { code: "CONFIGURATION_INVALID",
        preparationReasonCode: "MODEL_IDENTITY_MISMATCH" }), undefined,
        "ACP_SESSION_PREFERENCES_MODEL_IDENTITY_MISMATCH"],
      ...["EFFORT_CONTROL_UNAVAILABLE", "SPEED_CONTROL_UNAVAILABLE"].map(reason => ["preferences",
        Object.assign(new Error(canary), { code: "CONFIGURATION_INVALID", preparationReasonCode: reason }), undefined,
        `ACP_SESSION_PREFERENCES_${reason}`]),
      ["ensure", Object.assign(new Error(canary), { code: canary, detailCode: canary }), undefined,
        "ACP_SESSION_ENSURE_FAILED"],
      ["ensure", Object.assign(new Error(canary), { detailCode: "SESSION_RESUME_REQUIRED",
        cause: { code: -32603, message: `no rollout found for thread ${"x".repeat(16_384)}` } }), undefined,
        "ACP_SESSION_ENSURE_RESUME_REQUIRED"],
      ["preferences", missing, canary, "ACP_SESSION_PREFERENCES_MISSING_ROLLOUT"],
    ];
    for (const [stage, cause, recovery, expected] of variants) {
      await assert.rejects(withSessionPreparationDiagnostics(stage, async (observe) => {
        if (recovery === "record") return applyOrReplaceSessionPreferences(runtime, handle, options,
          // Loads the persisted fixture state used by this contract case.
          { model: "gpt-6-astra" }, { store: { /** Loads the persisted fixture state used by this contract case. */ async load() { storeReads++; return record; },

            // Persists the fixture state for the next lifecycle step.
            async save() { assert.fail("diagnostics cannot write a reset marker"); } }, canReplace: () => true, observe });
        observe(recovery);
        throw cause;
      }), (failure) => {
        assert.ok(failure instanceof SessionPreparationFailure);
        assert.equal(failure.cause, cause, "original classification and retryability remain available to the host");
        assert.equal(failure.preparationReasonCode, expected);
        assert.ok(expected.length <= 97);
        assert.doesNotMatch(JSON.stringify(failure), /secret-canary|private|https/);
        return true;
      });
    }
    assert.equal(storeReads, 1, "instrumentation adds no record reads");
    for (const [code, reason] of [
      ...[...variants.map(([, , , expected]) => expected), undefined, `${canary}`,
        "ACP_SESSION_ENSURE_SECRET_CANARY", "ACP_SESSION_ENSURE_FAILED_SECRET_CANARY"]
        .map((reason) => ["ACP_RUNTIME_FAILURE", reason]),
      ["AUTHENTICATION_REQUIRED", "ACP_SESSION_ENSURE_FAILED"],
      ...["ACP_SESSION_PREFERENCES_FAILED", "ACP_SESSION_PREFERENCES_EFFORT_CONTROL_UNAVAILABLE",
        "ACP_SESSION_PREFERENCES_SPEED_CONTROL_UNAVAILABLE"].map(reason => ["CONFIGURATION_INVALID", reason]),
    ]) {
      const child = new FakeChild();
      child.stdin.write = (frame, _encoding, callback) => {
        callback(undefined);
        const request = JSON.parse(frame);

        queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify({
          protocolVersion: "orchestra.acp-runtime-host.v1", kind: "response", id: request.id, ok: false,
          error: { code, retryable: code === "ACP_RUNTIME_FAILURE" || code === "AUTHENTICATION_REQUIRED", preparationReasonCode: reason,
            message: canary, cause: { message: canary }, arbitrary: canary },
        })}\n`)));
      };
      const client = new StdioAcpRuntimeHostClient({ executable: process.execPath, runtimeEntry: "runtime-host.js",
        agent: "codex", stateDir: "state", cwd: ".", environment: {}, workspaceAccess: "readOnly", spawnProcess: () => child });
      await assert.rejects(client.request("session.start", {}), (error) => {
        assert.equal(error.reasonCode, code === "ACP_RUNTIME_FAILURE" &&
          variants.some(([, , , expected]) => expected === reason) ? reason : code);
        assert.equal(error.code, code === "AUTHENTICATION_REQUIRED" ? code :
          code === "CONFIGURATION_INVALID" ? "PROTOCOL_FAILURE" : "TRANSPORT_FAILURE");
        assert.equal(error.retryable, code === "ACP_RUNTIME_FAILURE");
        assert.equal(error.preparationReasonCode, variants.some(([, , , expected]) => expected === reason) ||
          reason === "ACP_SESSION_PREFERENCES_FAILED" ? reason : undefined);
        assert.doesNotMatch(JSON.stringify(error), /secret-canary|private|https|SECRET_CANARY/);
        assert.equal(error.cause, undefined);
        return true;
      });
      child.exitCode = 0;
      child.emit("close", 0, null);
      await client.close();
    }
  });
  await assertContractCase("ADR-151/FR-RUNTIME-008: full UTF-8 escaped request admission rejects before child writes", async () => {
    for (const offset of [-1, 0, 1]) {
      const child = new FakeChild();
      const frames = [];
      const write = child.stdin.write;
      child.stdin.write = (frame, encoding, callback) => { frames.push(frame); write(frame, encoding, callback); };
      const client = new StdioAcpRuntimeHostClient({ executable: process.execPath, runtimeEntry: "runtime-host.js",
        agent: "codex", stateDir: "state", cwd: ".", environment: {}, workspaceAccess: "readOnly", spawnProcess: () => child });
      const method = "turn.start";
      const params = { prompt: '漢字é\\"\n', metadata: { receipt: "a".repeat(64) } };

      /** Measures the full escaped UTF-8 request envelope, including its trailing newline. */
      const size = () => Buffer.byteLength(`${JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1",
        kind: "request", id: "x".repeat(36), method, params })}\n`, "utf8");
      params.prompt += "x".repeat(256 * 1024 + offset - size());
      assert.equal(size(), 256 * 1024 + offset);
      if (offset <= 0) {
        await client.request(method, params);
        assert.equal(frames.length, 1);
        assert.equal(Buffer.byteLength(frames[0]), size());
      } else {
        await assert.rejects(client.request(method, params), (error) => {
          assert.equal(error.reasonCode, "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE");
          assert.equal(error.retryable, false);
          assert.deepEqual(error.counters, { requestFrameBytes: size(), requestFrameByteLimit: 256 * 1024 });
          assert.doesNotMatch(error.message, /漢字|receipt|prompt/);
          return true;
        });
        assert.equal(frames.length, 0, "rejected input never crosses the host pipe");
      }
      child.exitCode = 0;
      child.emit("close", 0, null);
      await client.close();
    }
  });

  await assertContractCase("ADR-115/NFR-REL-001: a stuck graceful host shutdown escalates to confirmed forced exit", async () => {
    const child = new FakeChild();
    const client = new StdioAcpRuntimeHostClient({
      executable: process.execPath,
      runtimeEntry: "runtime-host.js",
      agent: "ollama",
      stateDir: "C:\\runtime-state",
      cwd: "C:\\workspace",
      environment: {},
      workspaceAccess: "readWrite",
      spawnProcess: () => child,
    });

    await client.close();

    assert.deepEqual(child.killSignals, ["SIGKILL"]);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, "SIGKILL");
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: bounded activity frames contain failed pipes and retain the first failure", async () => {

    /** Encodes one correlated activity event as a newline-delimited host frame. */
    const frame = (event) => `${JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1",
      kind: "turn.event", sessionKey: "session-1", requestId: "request-1", event })}\n`;
    const edit = { type: "tool_call", toolCallId: "edit-1", kind: "edit", status: "completed", title: "Edit file",
      content: [{ type: "diff", oldText: "a".repeat(223_000), newText: "b".repeat(223_045) }],
      rawInput: { secretCanary: "x".repeat(2_000_000) }, rawOutput: "secret-canary" };
    const projected = projectRuntimeActivityEvent(edit);
    assert.deepEqual(projected, { type: "tool_call", toolCallId: "edit-1", kind: "edit", status: "completed", title: "Edit file" });
    assert.ok(Buffer.byteLength(frame(projected)) < 1024);
    assert.doesNotMatch(frame(projected), /secret|oldText|newText/);
    assert.equal(projectRuntimeActivityEvent({ type: "assistant", text: "hello" }).text, "hello");

    // DIAGNOSTICS.md: a failed call's reason crosses the pipe as codes, an argument's name and a count; never a value or its output.
    const refusal = (lines) => `MCP error -32602: Input validation error: Invalid arguments for tool diagram_write: ${lines.join("\n")}`;
    const failed = (id, result, title) => projectRuntimeActivityEvent({ type: "tool_call", toolCallId: id, status: "failed", title: title ?? "tool call", ...result }, titles);
    const titles = new Map();
    // Some adapters drop the title from the failed update, so the call is named as it started.
    projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "diagram-1", status: "in_progress", title: "Call MCP tool",
      rawInput: { server: "orchestra", tool: "diagram_write", arguments: { name: "private-name" } } }, titles);
    const refused = failed("diagram-1", { rawOutput: { isError: true, content: [{ type: "text", text: refusal([
      "Too big: expected array to have <=80 items at diagram.nodes", "Invalid string: must match pattern /^[a-z]$/u at diagram.nodes[3].id"]) }] } });
    assert.deepEqual(refused.failure, { reasonCode: "TOOL_ARGUMENT_TOO_BIG", field: "diagram.nodes", issues: 2 });
    assert.doesNotMatch(frame(refused), /private-name|must match|expected array/);
    assert.equal(titles.has("diagram-1"), false);
    // ACP content, as other adapters send it; each problem has its own code.
    for (const [line, reasonCode, field] of [
      ["Invalid input: expected array, received undefined at diagram.edges", "TOOL_ARGUMENT_MISSING", "diagram.edges"],
      ["Invalid input: expected string, received number at diagram.title", "TOOL_ARGUMENT_WRONG_TYPE", "diagram.title"],
      ['Invalid option: expected one of "flowchart"|"mindmap" at diagram.kind', "TOOL_ARGUMENT_NOT_ALLOWED", "diagram.kind"],
      ["Too small: expected string to have >=1 characters at name", "TOOL_ARGUMENT_TOO_SMALL", "name"],
      ["Invalid string: must match pattern /^[a-z]$/u at diagram.nodes[0].id", "TOOL_ARGUMENT_BAD_FORMAT", "diagram.nodes.id"],
      ['Unrecognized key: "children" at diagram.nodes[0]', "TOOL_ARGUMENT_UNKNOWN_FIELD", "diagram.nodes"],
      ["Invalid input", "TOOL_ARGUMENTS_INVALID", undefined],
    ]) {
      assert.deepEqual(failed("call", { content: [{ type: "content", content: { type: "text", text: refusal([line]) } }] }, "mcp__orchestra__diagram_write").failure,
        { reasonCode, ...(field === undefined ? {} : { field }), issues: 1 }, line);
    }
    // Another server's tool gets the code alone, and its own codes are not read.
    assert.deepEqual(failed("browser-1", { rawOutput: refusal(["Invalid input: expected string, received number at element"]) }, "mcp__playwright__browser_click").failure,
      { reasonCode: "TOOL_ARGUMENT_WRONG_TYPE", issues: 1 });
    assert.equal(failed("other-1", { rawOutput: JSON.stringify({ code: "SOMETHING_ELSE" }) }, "mcp__other__tool").failure, undefined);
    // An Orchestra tool's own reason: its bridge's code, a transport error or an unknown outcome, and a leading code.
    for (const [output, reasonCode] of [
      [JSON.stringify({ status: "unknown", code: "MANAGER_TOOL_COMMAND_FAILED", requestId: "r" }), "MANAGER_TOOL_COMMAND_FAILED"],
      [JSON.stringify({ status: "unknown", reasonCode: "TimeoutError", requestId: "r" }), "TIMEOUT_ERROR"],
      [JSON.stringify({ status: "unknown", reasonCode: "fetch failed", requestId: "r" }), "TOOL_OUTCOME_UNKNOWN"],
      ["MANAGER_TOOL_OUTCOME_UNKNOWN: Read read_project_context(section=receipts) before submitting another mutation.", "MANAGER_TOOL_OUTCOME_UNKNOWN"],
      ["MCP error -32602: Tool diagram_write not found", "TOOL_NOT_FOUND"],
    ]) assert.deepEqual(failed("bridge", { rawOutput: output }, "mcp__orchestra__delegate_work").failure, { reasonCode }, output);
    // A completed call, or a failure with nothing Orchestra knows, carries no reason.
    assert.equal(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "ok", status: "completed", title: "mcp__orchestra__diagram_write",
      rawOutput: refusal(["Too big"]) }).failure, undefined);
    assert.equal(failed("plain", { rawOutput: "private stack trace" }, "mcp__orchestra__diagram_write").failure, undefined);

    /** Binds the transport client to the supplied fake child process. */
    const create = (child) => new StdioAcpRuntimeHostClient({ executable: process.execPath,
      runtimeEntry: "runtime-host.js", agent: "codex", stateDir: "state", cwd: ".", environment: {},
      workspaceAccess: "readWrite", spawnProcess: () => child });
    for (const [bytes, expected] of [
      [frame(edit), "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE"],
      ["x".repeat(262_145), "ACP_RUNTIME_EVENT_FRAME_TOO_LARGE"],
      ["{bad\n", "ACP_RUNTIME_FRAME_JSON_INVALID"],
      ["{}\n", "ACP_RUNTIME_FRAME_ENVELOPE_INVALID"],
      [`${JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1", kind: "response" })}\n`, "ACP_RUNTIME_RESPONSE_ID_INVALID"],
      [`${JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1", kind: "unknown" })}\n`, "ACP_RUNTIME_FRAME_SHAPE_INVALID"],
    ]) {
      const child = new FakeChild();
      let writes = 0;
      child.stdin.write = () => { writes++; };
      const client = create(child);
      const pending = assert.rejects(client.request("turn.start", {}), (error) => {
        assert.equal(error.reasonCode, expected);
        if (expected.endsWith("TOO_LARGE")) {
          assert.ok(error.counters.eventFrameBytes > 262_144);
          assert.equal(error.counters.eventFrameByteLimit, 262_144);
        }
        return true;
      });
      child.stdout.emit("data", Buffer.from(bytes));
      child.stdin.emit("error", Object.assign(new Error("secret-canary"), { code: "EPIPE" }));
      child.stdout.emit("data", Buffer.from(frame(projected)));
      child.exitCode = 1;
      child.emit("close", 1, null);
      await pending;
      await client.close();
      assert.equal(await client.stopFailedRuntime(), true, "the failed pipe is cleaned only after child exit");
      assert.equal(writes, 1, "cleanup never writes to a failed transport");
      const events = await Array.fromAsync(client.events());
      assert.equal(events.filter((event) => event.kind === "failure").length, 1);
      assert.equal(events[0].reasonCode, expected);
      assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
    }
    const child = new FakeChild();
    // Writes the scripted transport payload at this test boundary.
    child.stdin = new Writable({ /** Writes the scripted transport payload at this test boundary. */ write(_chunk, _encoding, done) {
      done(Object.assign(new Error("secret-canary"), { code: "EPIPE" }));
    } });
    const client = create(child);
    await assert.rejects(client.request("turn.start", {}), { reasonCode: "ACP_RUNTIME_PIPE_FAILED" });
    await new Promise((resolve) => setImmediate(resolve));
    child.exitCode = 1;
    child.emit("close", 1, null);
    await client.close();
    assert.equal((await Array.fromAsync(client.events())).filter((event) => event.kind === "failure").length, 1);
    const batchChild = new FakeChild();
    const batchClient = create(batchChild);
    const batch = frame(projected).repeat(3000);
    assert.ok(Buffer.byteLength(batch) > 512 * 1024);
    batchChild.stdout.emit("data", Buffer.from(batch));
    assert.equal(batchChild.killSignals.length, 0, "coalesced valid frames are admitted individually");
    batchChild.exitCode = 0;
    batchChild.emit("close", 0, null);
    await batchClient.close();
    assert.equal((await Array.fromAsync(batchClient.events())).filter((event) => event.kind === "event").length, 3000);
  });

  await assertContractCase("ADR-341/FR-RUNTIME-008: concurrent stdio shutdowns join the same owned native exit", async () => {
    const child = new FakeChild();
    const ended = Promise.withResolvers();
    let shutdownRequests = 0;
    const write = child.stdin.write;
    child.stdin.write = (...args) => {
      if (JSON.parse(args[0]).method === "shutdown") shutdownRequests += 1;
      return write(...args);
    };
    child.stdin.end = () => ended.resolve();
    const client = new StdioAcpRuntimeHostClient({ executable: process.execPath, runtimeEntry: "runtime-host.js",
      agent: "codex", stateDir: "state", cwd: ".", environment: {}, workspaceAccess: "readWrite", spawnProcess: () => child });
    let first, second;
    try {
      first = client.close();
      await ended.promise;
      let secondSettled = false;
      second = client.close().then(() => { secondSettled = true; });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(secondSettled, false, "a closed pipe does not prove native settlement for a concurrent caller");
      assert.equal(shutdownRequests, 1);
      child.exitCode = 0;
      child.emit("close", 0, null);
      await Promise.all([first, second]);
      assert.deepEqual(child.killSignals, [], "the captured child exits naturally after the shared shutdown request");
    } finally {
      child.exitCode = 0;
      child.emit("close", 0, null);
      await Promise.allSettled([first, second]);
      await client.close();
    }
  });

  await assertContractCase("P10FAILEDHOSTSTOP-01/FR-RUNTIME-008: Stop on failed stdio requires child exit rather than an accepted kill signal", async () => {
    for (const exits of [true, false]) {
      const child = new FakeChild();
      if (!exits) child.kill = (signal) => { child.killSignals.push(signal); return true; };
      const client = new StdioAcpRuntimeHostClient({ executable: process.execPath, runtimeEntry: "runtime-host.js",
        agent: "codex", stateDir: "state", cwd: ".", environment: {}, workspaceAccess: "readWrite", spawnProcess: () => child });
      child.stdin.emit("error", Object.assign(new Error("fixture pipe failed"), { code: "EPIPE" }));
      await assert.rejects(client.request("turn.cancel", {}), { reasonCode: "ACP_RUNTIME_PIPE_FAILED" });
      const nativeSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...args) => delay === 2_000
        ? queueMicrotask(() => callback(...args)) : nativeSetTimeout(callback, delay, ...args);
      try {
        if (exits) assert.equal(await client.stopFailedRuntime(), true);
        else {
          await assert.rejects(client.stopFailedRuntime(), { reasonCode: "ACP_RUNTIME_HOST_CLOSE_TIMEOUT" });
          await assert.rejects(client.stopFailedRuntime(), { reasonCode: "ACP_PROCESS_STOP_UNCONFIRMED" }, "a closed transport is not native stop proof");
        }
        assert.ok(child.killSignals.includes("SIGKILL"));
      } finally {
        globalThis.setTimeout = nativeSetTimeout;
        child.exitCode = 1;
        child.emit("close", 1, null);
        await client.close();
      }
    }
  });
}
