// Verifies ACP runtime preferences persist exact provider choices and reject stale or partially discovered revisions.
import assert from "node:assert/strict";
import test from "node:test";
import { readAdvertisedModels } from "../../integrations/acp/runtime-host/advertised-models.js";
import { readClaudePublishedModels, configureClaudeModel } from "../../integrations/acp/runtime-host/claude-model-catalog.js";
import claudeCatalog from "../../testkit/fixtures/claude-model-catalog.json" with { type: "json" };
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";
import { sessionPreparationTimer } from "../../integrations/acp/runtime-host/session-preparation-diagnostics.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("P10MODELS-01/FR-RUNTIME-006: persistent relay refreshes model facts without caching or accepting arbitrary methods", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-model-relay-"));
  let runtime;
  t.after(async () => { await runtime?.stop(); await rm(root, { recursive: true, force: true }); });
  const runtimeEntry = join(root, "host.mjs");
  await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
let calls = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === "session.start") {
    process.stdout.write(JSON.stringify({ protocolVersion: 'orchestra.acp-runtime-host.v1', kind: 'response', id: request.id,
      ok: true, result: { sessionKey: request.params.sessionKey, calls: ++calls, preparationTiming: { sessionEnsureMs: 50 } } }) + '\\n');
    return;
  }
  if (request.params?.preparationReasonCode !== undefined) {
    process.stdout.write(JSON.stringify({ protocolVersion: 'orchestra.acp-runtime-host.v1', kind: 'response', id: request.id,
      ok: false, error: { code: 'CONFIGURATION_INVALID', retryable: false, preparationReasonCode: request.params.preparationReasonCode, message: 'secret-canary' } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ protocolVersion: 'orchestra.acp-runtime-host.v1', kind: 'response', id: request.id,
    ok: true, result: { models: [{ id: 'claude-fable-5-1[1m]', label: 'Fable' }], calls: ++calls } }) + '\\n');
});`);
  const binding = { tenantId: "test", projectId: "discovery", attemptId: "model-discovery" };
  runtime = await startRuntimeService({ binding, instanceId: "model-relay", configurationDigest: "model-relay-test",
    token: "model-relay-test-token", descriptorPath: join(root, "descriptor.json"), executable: process.execPath,
    runtimeEntry, cwd: root, environment: process.env });
  const post = async (route, body, lease) => fetch(`${runtime.baseUrl}${route}`, { method: "POST", headers: {
    Authorization: "Bearer model-relay-test-token", "Content-Type": "application/json", ...(lease === undefined ? {} : { "x-orchestra-runtime-lease": lease }),
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const { lease } = await (await post("/runtime/v1/attach", { binding, configurationDigest: "model-relay-test", controllerId: "test:models" })).json();
  assert.ok(lease);
  assert.equal((await post("/runtime/v1/request", { method: "models.list", params: {} })).status, 409);
  for (const calls of [1, 2]) {
    const response = await post("/runtime/v1/request", { method: "models.list", params: {} }, lease);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result, { models: [{ id: "claude-fable-5-1[1m]", label: "Fable" }], calls });
  }
  for (const reason of ["ACP_SESSION_PREFERENCES_EFFORT_CONTROL_UNAVAILABLE", "secret-canary"]) {
    const response = await post("/runtime/v1/request", { method: "models.list", params: { preparationReasonCode: reason } }, lease);
    assert.equal(response.status, 409);
    const error = (await response.json()).error;
    assert.equal(error.code, "CONFIGURATION_INVALID");
    assert.equal(error.preparationReasonCode, reason.startsWith("ACP_SESSION_") ? reason : undefined);
    assert.equal(JSON.stringify(error).includes("secret-canary"), false);
  }
  assert.equal((await post("/runtime/v1/request", { method: "arbitrary.command", params: {} }, lease)).status, 409);
  const prepare = () => post("/runtime/v1/request", { method: "session.start", params: { sessionKey: "one" } }, lease)
    .then(response => response.json());
  assert.deepEqual((await prepare()).result, { sessionKey: "one", calls: 3, preparationTiming: { sessionEnsureMs: 50 } });
  assert.deepEqual((await prepare()).result, { sessionKey: "one", calls: 3 }, "replays cannot count an earlier session's preparation twice");
});

test("FR-RUNTIME-006: session preparation measures each step separately with a monotonic clock", () => {
  const samples = [10.7, 12.2, 20, 142.4, 145.5, 159.9, 159.9];
  const timing = sessionPreparationTimer(() => samples.shift());
  for (const step of ["sessionLookupMs", "catalogRetryMs", "sessionEnsureMs", "mcpSupportCheckMs", "sessionPreferencesMs", "steeringCheckMs"])
    timing.mark(step);
  assert.deepEqual(timing.counters, { sessionLookupMs: 2, catalogRetryMs: 8, sessionEnsureMs: 122, mcpSupportCheckMs: 3,
    sessionPreferencesMs: 14, steeringCheckMs: 0 });
});

test("P10MODELS-01/FR-RUNTIME-006: discovery supports all three providers and closes without prompting or configuring a model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-native-catalog-"));
  const controlsFile = join(root, "controls.json"), previous = process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
  process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = controlsFile;
  t.after(async () => { if (previous === undefined) delete process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
    else process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = previous; await rm(root, { recursive: true, force: true }); });
  const calls = [];
  const handle = { sessionKey: "discovery" };
  const runtime = {
    /** Creates or reuses the provider session required by this case. */ async ensureSession(input) {
      calls.push(["ensure", input]);
      if (input.agent === "codex") await writeFile(controlsFile, JSON.stringify({ version: 1,
        modelIds: ["gpt-6-astra", "gpt-6-luna", "gpt-6-sol"], controls: [] }));
      return handle;
    },
    /** Returns the fixture session status observed by the runtime. */ async getStatus(input) { assert.equal(input.handle, handle); return { details: { configOptions: [{ id: "model", options: [
      { value: "claude-fable-5-1[1m]", name: "Fable", description: "Fable 5.1" }, { value: "opus", name: "Opus" },
    ] }] } }; },
    /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) { calls.push(["close", input]); },
  };
  assert.deepEqual((await readAdvertisedModels(runtime, "claude", ".", async () => [])).models, [
    { id: "claude-fable-5-1[1m]", label: "Fable", description: "Fable 5.1" }, { id: "opus", label: "Opus" },
  ]);
  assert.equal(calls[0][1].mode, "oneshot");
  assert.equal(calls[1][1].discardPersistentState, true);
  runtime.getStatus = async () => { throw new Error("failure"); };
  await assert.rejects(readAdvertisedModels(runtime, "claude", "."), /failure/u);
  assert.equal(calls.filter(([method]) => method === "close").length, 2);
  await assert.rejects(readAdvertisedModels(runtime, "unconfigured", "."), /UNSUPPORTED/u);
  assert.equal(calls.filter(([method]) => method === "ensure").length, 2);
  runtime.getStatus = async () => ({ details: { configOptions: [{ id: "model", options: [
    { value: "gpt-6-astra", name: "GPT-6-Astra", description: null },
  ] }] } });
  assert.deepEqual((await readAdvertisedModels(runtime, "codex", ".")).models, [{ id: "gpt-6-astra", label: "GPT-6-Astra" }]);
  // ADR-294: an entry the reader cannot use is skipped instead of discarding the picker.
  const previousStatus = runtime.getStatus;
  runtime.getStatus = async () => ({ details: { configOptions: [{ id: "model", options: [
    { value: "gpt-6-luna", name: "GPT-6 Luna" }, { value: "bad id!", name: "Broken" }, { value: "gpt-6-sol", name: "GPT-6 Sol", description: 7 },
    { value: "gpt-6-luna", name: "Duplicate" }, { value: "gpt-6-sol", name: "GPT-6 Sol" },
  ] }] } });
  assert.deepEqual((await readAdvertisedModels(runtime, "codex", ".")).models, [{ id: "gpt-6-luna", label: "GPT-6 Luna" }, { id: "gpt-6-sol", label: "GPT-6 Sol" }]);
  runtime.getStatus = previousStatus;
  runtime.getStatus = async () => ({ models: { availableModelIds: ["auto", "gemini-3.8-flash"] } });
  assert.deepEqual((await readAdvertisedModels(runtime, "copilot", ".")).models, [{ id: "auto", label: "auto" }, { id: "gemini-3.8-flash", label: "gemini-3.8-flash" }]);
  assert.deepEqual(calls.filter(([method]) => method === "ensure").map(([, input]) => input.agent), ["claude", "claude", "codex", "codex", "copilot"]);
  assert.equal(calls.filter(([method]) => method === "close").length, 5);
});

test("P10CLAUDECAT-01/FR-RUNTIME-006: complete Claude catalog retains overflow IDs and rejects incomplete observations", async () => {
  const options = { now: () => Date.parse("2026-09-14T00:00:00Z"), fetchImpl: async (url, request) => {
    assert.equal(url, "https://downloads.claude.ai/model-catalog/v1/catalog.json");
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.Authorization, undefined);
    return Response.json(claudeCatalog);
  } };
  const published = await readClaudePublishedModels(options);
  assert.deepEqual(published.map(({ id }) => id), claudeCatalog.surfaces.cc.model_selector_config[0].models.slice(0, 6).map(({ id }) => id));
  let closed = 0;
  const runtime = { /** Creates or reuses the provider session required by this case. */ async ensureSession() { return {}; }, /** Releases the fixture session or runtime at this lifecycle boundary. */ async close() { closed++; },
    /** Returns the fixture session status observed by the runtime. */ async getStatus() { return { details: { configOptions: [{ id: "model", options: [
      { name: "Primary", options: [{ value: "opus", name: "Opus" }] },
      { name: "More", options: [{ value: "claude-opus-4-6", name: "Opus 4.6 from ACP" }] },
    ] }] } }; } };
  const combined = await readAdvertisedModels(runtime, "claude", ".", () => readClaudePublishedModels(options));
  assert.equal(combined.models.length, 7);
  assert.equal(combined.models.find(({ id }) => id === "claude-opus-4-6").label, "Opus 4.6 from ACP");
  assert.ok(combined.models.some(({ id }) => id === "claude-fable-5"));
  await assert.rejects(readAdvertisedModels(runtime, "claude", ".", async () => { throw new Error("catalog offline"); }), /catalog offline/u);
  assert.equal(closed, 2, "a partial catalog still closes its empty discovery session");
  for (const mutate of [
    (doc) => { doc.schema_version = 2; },
    (doc) => { doc.expires_at = "2026-09-13T00:00:00Z"; },
    (doc) => { doc.surfaces.cc.model_selector_config[0].models = []; },
    (doc) => { for (const row of doc.surfaces.cc.model_selector_config[0].models) row.id = "bad id"; },
  ]) {
    const doc = structuredClone(claudeCatalog); mutate(doc);
    await assert.rejects(readClaudePublishedModels({ ...options, fetchImpl: async () => Response.json(doc) }), /MODEL_DISCOVERY_INVALID/u);
  }
  // ADR-294: one unreadable or repeated row is skipped; the rest of the catalog still arrives.
  const rows = claudeCatalog.surfaces.cc.model_selector_config[0].models;
  const partial = structuredClone(claudeCatalog);
  partial.surfaces.cc.model_selector_config[0].models = [{ ...rows[0], id: "bad id" }, { ...rows[1], future_field: { nested: true } },
    rows[1], { id: "claude-next", name: "Next", offered_on: ["first_party"], unexpected: 1 }];
  const kept = await readClaudePublishedModels({ ...options, fetchImpl: async () => Response.json(partial) });
  assert.deepEqual(kept.map(({ id }) => id), [rows[1].id, "claude-next"]);
  for (const response of [new Response(null, { status: 503 }), new Response("x".repeat(1024 * 1024 + 1))]) {
    await assert.rejects(readClaudePublishedModels({ ...options, fetchImpl: async () => response }), /MODEL_DISCOVERY_(?:FAILED|INVALID)/u);
  }
  const environment = { unrelated: "preserved", ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "old" };
  configureClaudeModel(environment, "claude-opus-4-6");
  assert.deepEqual(environment, { unrelated: "preserved", ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-opus-4-6" });
  configureClaudeModel(environment, "default");
  assert.deepEqual(environment, { unrelated: "preserved" });
  assert.throws(() => configureClaudeModel(environment, "invalid model"), /CONFIGURATION_INVALID/u);
});

import {
  applyAndVerifySessionPreferences,
  applyOrReplaceSessionPreferences,
  markOversizedManagerConversation,
  codexAdapterConfiguration,
  retainedConversationOptions,
} from "../../integrations/acp/runtime-host/session-preferences.js";

test("FR-RUNTIME-008: a size-refused Manager starts fresh only after that exact conversation closes", async () => {
  const key = "manager-key";
  const session = { cwd: "project", mode: "persistent", lastFailure: "PROVIDER_REQUEST_TOO_LARGE",
    handle: { cwd: "project", sessionKey: key, acpxRecordId: key, backendSessionId: "provider-thread" } };
  const record = { schema: "acpx.session.v1", closed: true, cwd: "project", acpxRecordId: key, acpSessionId: "provider-thread",
    messages: [{ id: "receipt" }], acpx: { retained: true } };
  const saved = [];
  const mark = (role = "manager", patch = {}, update = {}, current = () => true) =>
    markOversizedManagerConversation({
      async load(id) { assert.equal(id, key); return { ...record, ...update }; },
      async save(value) { saved.push(value); },
    }, role, key, { ...session, ...patch }, current);
  for (const role of ["reader", "subagent", ""]) assert.equal(await mark(role), false);
  for (const patch of [{ mode: "oneshot" }, { lastFailure: "AUTHENTICATION_REQUIRED" }, { lastFailure: undefined },
    { handle: { ...session.handle, sessionKey: "another-manager-lane" } }]) assert.equal(await mark("manager", patch), false);
  for (const update of [{ closed: false }, { acpxRecordId: "another-project" }, { acpSessionId: "renewed" }, { cwd: "moved" }]) {
    assert.equal(await mark("manager", {}, update), false);
  }
  let checks = 0;
  assert.equal(await mark("manager", {}, {}, () => ++checks === 1), false);
  assert.equal(saved.length, 0);
  assert.equal(await mark(), true);
  assert.deepEqual(saved, [{ ...record, acpx: { retained: true, reset_on_next_ensure: true } }]);
});

test("P10READINESSPROBE-01/FR-RUNTIME-006/008: rebuilt readiness never resumes an old provider record; Task retries retain it", async () => {
  let reads = 0;
  const record = { acpSessionId: "retained-task-session", cwd: "old-workspace" };
  const store = { async load() { reads += 1; return record; } };
  const relocation = { previousCwd: "old-workspace", currentCwd: "new-workspace" };
  assert.deepEqual(await retainedConversationOptions(store, "probe", false, relocation, "oneshot"), {});
  assert.equal(reads, 0, "an unavailable old readiness session is not consulted on restart");
  await assert.rejects(retainedConversationOptions(store, "task", true, undefined, "oneshot"), { code: "CONFIGURATION_INVALID" });
  assert.deepEqual(await retainedConversationOptions(store, "task", true, relocation),
    { resumeSessionId: record.acpSessionId, requireExisting: true });
  record.acpx = { reset_on_next_ensure: true };
  await assert.rejects(retainedConversationOptions(store, "task", true, relocation), { code: "TASK_RETRY_CONTEXT_UNAVAILABLE" });
});

test("P10RT-07/FR-RUNTIME-006: Codex resume defaults contain only exact selected preferences", () => {
  const disabled = {
    "features.context_management.experimental_mode": false,
    "features.unbounded_connection_retries": false,
  };
  assert.deepEqual(JSON.parse(codexAdapterConfiguration({})), disabled);
  assert.deepEqual(JSON.parse(codexAdapterConfiguration({
    model: "gpt-5.6-sol", effort: "medium", speed: "standard",
    sandbox_mode: "danger-full-access", api_key: "must-not-copy",
  })), { ...disabled, model: "gpt-5.6-sol", model_reasoning_effort: "medium", service_tier: null });
  assert.deepEqual(JSON.parse(codexAdapterConfiguration({ speed: "fast" })), { ...disabled, service_tier: "fast" });
});

test("P10RT-08/FR-RUNTIME-006: context opt-in is explicit, fixed and Astra-only", () => {
  const flag = "features.context_management.experimental_mode";
  assert.deepEqual(JSON.parse(codexAdapterConfiguration({
    model: "gpt-6-astra", experimentalContextManagement: true,
    features: { arbitrary: true }, api_key: "must-not-copy",
  })), { model: "gpt-6-astra", [flag]: true, "features.unbounded_connection_retries": false });
  for (const value of [undefined, false]) {
    assert.equal(JSON.parse(codexAdapterConfiguration({
      model: "gpt-6-astra", experimentalContextManagement: value,
    }))[flag], false);
  }
  for (const preferences of [
    { experimentalContextManagement: true },
    { model: "gpt-5.6-sol", experimentalContextManagement: true },
    { model: "gpt-6-astra", experimentalContextManagement: "true" },
    { model: "gpt-6-astra", experimentalContextManagement: null },
  ]) {
    assert.throws(() => codexAdapterConfiguration(preferences), { code: "CONFIGURATION_INVALID" });
  }
});

test("P10RT-07/FR-RUNTIME-006: restoring a model refreshes its advertised controls before applying speed", async () => {
  for (const speed of ["standard", "fast"]) {
    let restored = false;
    const calls = [];
    const runtime = {

      /** Returns the fixture session status observed by the runtime. */ async getStatus() {
        return {
          models: { currentModelId: "gpt-5.6-sol" },
          details: { configOptions: restored
            ? [{ id: "model", currentValue: "gpt-5.6-sol" }]
            : [{ id: "model", currentValue: "gpt-5.6-sol" },
              { id: "fast-mode", currentValue: "off" }] },
        };
      },
      /** Records the ACP configuration option sent by the client. */ async setConfigOption({ key, value }) {
        calls.push([key, value]);
        assert.equal(key, "model", "must not use the stale fast-mode control");
        restored = true;
      },
    };
    const applied = applyAndVerifySessionPreferences(runtime, {}, {
      model: "gpt-5.6-sol", speed,
    });
    if (speed === "standard") await applied;
    else await assert.rejects(applied, { code: "CONFIGURATION_INVALID" });
    assert.deepEqual(calls, [["model", "gpt-5.6-sol"]]);
  }
});

test("P8-33/FR-RUNTIME-006: ACP preferences are ordered and verified", async () => {
  const calls = [];
  const handle = { sessionKey: "session-one" };
  const runtime = {

    /** Records the ACP configuration option sent by the client. */ async setConfigOption(input) { calls.push([input.key, input.value]); },

    /** Returns the fixture session status observed by the runtime. */ async getStatus(input) {
      assert.equal(input.handle, handle);
      calls.push(["read"]);
      return {
        models: { currentModelId: "claude-opus-5", availableModelIds: [] },
        details: { configOptions: [
          { id: "effort", currentValue: "high" },
          { id: "fast", currentValue: "on" },
        ] },
      };
    },
  };

  await applyAndVerifySessionPreferences(runtime, handle, {
    model: "claude-opus-5",
    effort: "high",
    speed: "fast",
  });
  assert.deepEqual(calls, [
    ["model", "claude-opus-5"],
    ["read"],
    ["effort", "high"],
    ["read"],
  ]);
});

test("FR-RUNTIME-006: an implicit model retains the initial status read before dependent controls", async () => {
  const calls = [];
  await applyAndVerifySessionPreferences({
    async getStatus() {
      calls.push("read");
      return { details: { configOptions: [{ id: "reasoning_effort", currentValue: calls.length === 1 ? "low" : "high" }] } };
    },
    async setConfigOption({ key }) { calls.push(key); },
  }, {}, { effort: "high" });
  assert.deepEqual(calls, ["read", "reasoning_effort", "read"]);
});

test("P8-33/FR-RUNTIME-006: ACP preference mismatches fail closed", async () => {
  const runtime = {

    /** Records the ACP configuration option sent by the client. */ async setConfigOption() {},

    /** Returns the fixture session status observed by the runtime. */ async getStatus() {
      return {
        models: { currentModelId: "claude-sonnet-5", availableModelIds: [] },
        details: { configOptions: [] },
      };
    },
  };
  await assert.rejects(
    applyAndVerifySessionPreferences(runtime, {}, {
      model: "claude-opus-5",
      effort: undefined,
      speed: undefined,
    }),
    /model preference was not applied exactly/u,
  );
});

test("claude-model-verification/FR-RUNTIME-006: exact Claude versions never substitute a moving alias", async () => {
  let model = "opus";
  const calls = [];
  const runtime = {
    /** Records the ACP configuration option sent by the client. */ async setConfigOption({ key, value }) { calls.push([key, value]); model = value; },
    /** Returns the fixture session status observed by the runtime. */ async getStatus() {
      return { models: { currentModelId: model, availableModelIds: ["opus"] }, details: { configOptions: [] } };
    },
  };
  await applyAndVerifySessionPreferences(runtime, {}, { runtimeKind: "claude", model: "claude-opus-5" });
  assert.deepEqual(calls, [["model", "claude-opus-5"]]);

  for (const observed of ["opus", "claude-opus-4-8", "claude-sonnet-5", "claude-opus-6"]) {
    const different = {
      /** Records the ACP configuration option sent by the client. */ async setConfigOption() {},
      /** Returns the fixture session status observed by the runtime. */ async getStatus() {
        return { models: { currentModelId: observed, availableModelIds: [observed] }, details: { configOptions: [] } };
      },
    };
    await assert.rejects(
      applyAndVerifySessionPreferences(different, {}, { runtimeKind: "claude", model: "claude-opus-5" }),
      (error) => error.code === "CONFIGURATION_INVALID" && error.preparationReasonCode === "MODEL_IDENTITY_MISMATCH",
    );
  }
});

test("P8-35/FR-RUNTIME-002: Codex-advertised preference ids replace stale generic aliases", async () => {
  const calls = [];
  let applied = false;
  const runtime = {

    /** Records the ACP configuration option sent by the client. */ async setConfigOption(input) {
      calls.push([input.key, input.value]);
      if (input.key === "fast-mode") applied = true;
    },

    /** Returns the fixture session status observed by the runtime. */ async getStatus() {
      return {
        models: {
          currentModelId: "gpt-5.6-terra",
          availableModelIds: ["gpt-5.6-terra"],
        },
        details: {
          configOptions: [
            {
              id: "model",
              currentValue: "gpt-5.6-terra",
            },
            {
              id: "reasoning_effort",
              currentValue: "xhigh",
            },
            {
              id: "fast-mode",
              currentValue: applied ? "off" : "on",
            },
          ],
        },
      };
    },
  };

  await applyAndVerifySessionPreferences(runtime, {}, {
    model: "gpt-5.6-terra",
    effort: "xhigh",
    speed: "standard",
  });

  assert.deepEqual(calls, [
    ["model", "gpt-5.6-terra"],
    ["reasoning_effort", "xhigh"],
    ["fast-mode", "off"],
  ]);
});

test("P8-43/FR-RUNTIME-002: standard speed accepts agents without a Fast-mode option", async () => {
  const calls = [];
  const runtime = {

    /** Records the ACP configuration option sent by the client. */ async setConfigOption(input) {
      calls.push([input.key, input.value]);
    },

    /** Returns the fixture session status observed by the runtime. */ async getStatus() {
      return {
        models: {
          currentModelId: "claude-opus-4-8",
          availableModelIds: ["claude-opus-4-8"],
        },
        details: {
          configOptions: [{
            id: "model",
            currentValue: "claude-opus-4-8",
          }],
        },
      };
    },
  };

  await applyAndVerifySessionPreferences(runtime, {}, {
    model: "claude-opus-4-8",
    effort: undefined,
    speed: "standard",
  });

  assert.deepEqual(calls, [["model", "claude-opus-4-8"]]);
});

test("P10-06/FR-RUNTIME-006: a stale restored session is discarded and replaced with exact project preferences", async () => {
  const stale = { sessionKey: "stale" };
  const fresh = { sessionKey: "fresh" };
  const values = new Map([
    [stale, { model: "gpt-5.6-sol", effort: "xhigh" }],
    [fresh, { model: "gpt-5.6-sol", effort: "xhigh" }],
  ]);
  const closes = [];
  const ensures = [];
  const runtime = {
    /** Returns the fixture session status observed by the runtime. */ async getStatus({ handle }) {
      const value = values.get(handle);
      return {
        models: {
          currentModelId: value.model,
          availableModelIds: ["gpt-5.6-sol"],
        },
        details: {
          configOptions: [
            { id: "model", currentValue: value.model },
            { id: "reasoning_effort", currentValue: value.effort },
          ],
        },
      };
    },
    /** Records the ACP configuration option sent by the client. */ async setConfigOption({ handle, key, value }) {
      if (handle !== fresh) return;
      const current = values.get(handle);
      if (key === "model") current.model = value;
      if (key === "reasoning_effort") current.effort = value;
    },

    /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) {
      closes.push(input);
    },

    /** Creates or reuses the provider session required by this case. */ async ensureSession(input) {
      ensures.push(input);
      return fresh;
    },
  };
  const ensureOptions = {
    sessionKey: "manager-session",
    agent: "codex",
    mode: "persistent",
    cwd: "C:/project",
    resumeSessionId: "provider-session-from-disk",
    sessionOptions: { model: "gpt-5.6-sol" },
  };

  const result = await applyOrReplaceSessionPreferences(
    runtime,
    stale,
    ensureOptions,
    { model: "gpt-5.6-sol", effort: "high", speed: undefined },
  );

  assert.equal(result, fresh);
  assert.deepEqual(closes, [{
    handle: stale,
    reason: "orchestra-stale-session-preferences",
    discardPersistentState: true,
  }]);
  assert.deepEqual(ensures, [{
    sessionKey: "manager-session",
    agent: "codex",
    mode: "persistent",
    cwd: "C:/project",
    sessionOptions: { model: "gpt-5.6-sol" },
  }]);
  assert.equal(values.get(fresh).effort, "high");
});

test("P10-06/FR-RUNTIME-006: an incompatible fresh session is discarded and still fails closed", async () => {
  const stale = { sessionKey: "stale" };
  const fresh = { sessionKey: "fresh" };
  const closes = [];
  const runtime = {
    /** Returns the fixture session status observed by the runtime. */ async getStatus({ handle }) {
      return {
        models: {
          currentModelId: "gpt-5.6-sol",
          availableModelIds: ["gpt-5.6-sol"],
        },
        details: {
          configOptions: [
            { id: "model", currentValue: "gpt-5.6-sol" },
            { id: "reasoning_effort", currentValue: "xhigh" },
          ],
        },
        handle,
      };
    },

    /** Records the ACP configuration option sent by the client. */ async setConfigOption() {},

    /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) {
      closes.push(input);
    },

    /** Creates or reuses the provider session required by this case. */ async ensureSession() {
      return fresh;
    },
  };

  await assert.rejects(
    applyOrReplaceSessionPreferences(
      runtime,
      stale,
      { sessionKey: "manager-session", agent: "codex", mode: "persistent" },
      { model: "gpt-5.6-sol", effort: "high", speed: undefined },
    ),
    /reasoning_effort preference was not applied exactly/u,
  );
  assert.deepEqual(
    closes.map(({ handle, discardPersistentState }) => ({
      handle,
      discardPersistentState,
    })),
    [
      { handle: stale, discardPersistentState: true },
      { handle: fresh, discardPersistentState: true },
    ],
  );
});

test("P10-06/NFR-REL-003: non-configuration failures do not discard provider state", async () => {
  const closes = [];
  const transportFailure = Object.assign(new Error("provider unavailable"), {
    code: "TRANSPORT_FAILURE",
  });
  const runtime = {
    async setConfigOption({ key }) { assert.equal(key, "model"); },

    /** Returns the fixture session status observed by the runtime. */ async getStatus() {
      throw transportFailure;
    },

    /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) {
      closes.push(input);
    },
  };

  for (const session of [runtime, { ...runtime, async setConfigOption() { throw transportFailure; } }]) {
    await assert.rejects(applyOrReplaceSessionPreferences(
      session,
      { sessionKey: "unreachable" },
      { sessionKey: "manager-session", agent: "codex", mode: "persistent" },
      { model: "gpt-5.6-sol", effort: "high", speed: undefined },
    ), (error) => error === transportFailure);
  }
  assert.deepEqual(closes, []);
});

test("ADR-151: only a proven unsubmitted missing Codex thread can be replaced during readiness", async () => {
  for (const scenario of ["empty", "empty-data", "message", "prompt", "usage", "sequence", "unknown", "active", "other-error", "explicit-resume", "changed-during-close"]) {
    const old = { sessionKey: "session:1", acpxRecordId: "session:1" };
    const fresh = { sessionKey: "session:1", acpxRecordId: "session:1", fresh: true };
    const missing = Object.assign(new Error("resume failed"), { detailCode: "SESSION_RESUME_REQUIRED",
      cause: Object.assign(new Error(scenario === "other-error" ? "connection lost" : "no rollout found for thread test-thread"), { code: -32603 }) });
    if (scenario === "empty-data") {
      missing.cause.message = "Internal error";
      missing.cause.data = { message: "no rollout found for thread test-thread" };
    }
    let record = { schema: "acpx.session.v1", acpxRecordId: "session:1", acpSessionId: "provider:1",
      cwd: "/workspace", lastSeq: 0, messages: [], cumulative_token_usage: {}, request_token_usage: {}, acpx: {} };
    if (scenario === "message") record.messages.push({ User: { content: [] } });
    if (scenario === "prompt") record.lastPromptAt = "2026-09-01";
    if (scenario === "usage") record.cumulative_token_usage.input_tokens = 1;
    if (scenario === "sequence") record.lastSeq = 1;
    if (scenario === "unknown") delete record.cumulative_token_usage;
    const calls = [];
    const runtime = {
      /** Returns the fixture session status observed by the runtime. */ async getStatus({ handle }) { if (!handle.fresh) throw missing; return { models: { currentModelId: "gpt-6-astra" } }; },

      /** Records the ACP configuration option sent by the client. */ async setConfigOption() {},

      /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) { calls.push(["close", input]); if (scenario === "changed-during-close") record.messages.push({ User: {} }); },

      /** Creates or reuses the provider session required by this case. */ async ensureSession() { calls.push(["ensure"]); assert.equal(record.acpx.reset_on_next_ensure, true); return fresh; },
    };
    const operation = applyOrReplaceSessionPreferences(runtime, old,
      { sessionKey: "session:1", agent: "codex", mode: "persistent", cwd: "/workspace",
        ...(scenario === "explicit-resume" ? { resumeSessionId: "provider:1" } : {}) },
      { model: "gpt-6-astra" },
      { store: { /** Loads the persisted fixture state used by this contract case. */ async load() { return structuredClone(record); }, /** Persists the fixture state for the next lifecycle step. */ async save(value) { calls.push(["save"]); record = value; } },
        canReplace: () => scenario !== "active" });
    if (scenario.startsWith("empty")) {
      assert.equal(await operation, fresh);
      assert.deepEqual(calls.map(([kind]) => kind), ["close", "save", "ensure"]);
      assert.equal(calls[0][1].discardPersistentState, undefined, "no provider history deletion");
    } else {
      await assert.rejects(operation, (error) => error === missing);
      assert.deepEqual(calls.map(([kind]) => kind), scenario === "changed-during-close" ? ["close"] : []);
    }
  }

  // P10DOGFOOD-08/FR-RUNTIME-006: codex-acp 1.6.0's synthetic startup update,
  // after ACPX 0.13.1 serialization. It has no rawOutput or conversation body.
  const startupMessage = (server = "github") => {
    const id = `mcp_startup.${encodeURIComponent(server)}`, name = `mcp__${server}__startup`;
    return { Agent: { content: [{ ToolUse: { id, name, raw_input: "{}", input: {},
      is_input_complete: true, thought_signature: null } }],
    tool_results: { [id]: { tool_use_id: id, tool_name: name, is_error: true, content: { Text: "" } } } } };
  };

  const toolOf = (record) => record.messages[0].Agent.content[0].ToolUse;

  const resultOf = (record) => record.messages[0].Agent.tool_results[toolOf(record).id];
  const mutations = [
    ["extra-message", (record) => record.messages.push(startupMessage())],
    ["user-message", (record) => record.messages.push({ User: { id: "human", content: [] } })],
    ["resume-message", (record) => record.messages.push("Resume")],
    ["agent-text", (record) => record.messages[0].Agent.content.push({ Text: "" })],
    ["agent-thinking", (record) => record.messages[0].Agent.content.push({ Thinking: { text: "", signature: null } })],
    ["agent-redacted", (record) => record.messages[0].Agent.content.push({ RedactedThinking: "" })],
    ["extra-tool", (record) => record.messages[0].Agent.content.push(startupMessage().Agent.content[0])],
    ["extra-result", (record) => { record.messages[0].Agent.tool_results.other = { ...resultOf(record) }; }],
    ["unknown-server", (record) => { record.messages = [startupMessage("unknown")]; }],
    ["case-variant", (record) => { record.messages = [startupMessage("GitHub")]; }],
    ["ordinary-tool", (record) => { toolOf(record).id = "tool:1"; toolOf(record).name = "mcp__github__read"; }],
    ["wrong-id", (record) => { toolOf(record).id += ".other"; }],
    ["wrong-title", (record) => { toolOf(record).name += "_other"; }],
    ["wrong-result-id", (record) => { resultOf(record).tool_use_id = "other"; }],
    ["wrong-result-name", (record) => { resultOf(record).tool_name = "other"; }],
    ["nonempty-input", (record) => { toolOf(record).input = { argument: "present" }; }],
    ["array-input", (record) => { toolOf(record).input = []; }],
    ["null-input", (record) => { toolOf(record).input = null; }],
    ["nondefault-raw-input", (record) => { toolOf(record).raw_input = "{ }"; }],
    ["incomplete", (record) => { toolOf(record).is_input_complete = false; }],
    ["success", (record) => { resultOf(record).is_error = false; }],
    ["signature", (record) => { toolOf(record).thought_signature = "present"; }],
    ["missing-signature", (record) => { delete toolOf(record).thought_signature; }],
    ["result-body", (record) => { resultOf(record).content.Text = "present"; }],
    ["result-image", (record) => { resultOf(record).content = { Image: {} }; }],
    ["raw-output", (record) => { resultOf(record).output = {}; }],
    ["missing-result", (record) => { record.messages[0].Agent.tool_results = {}; }],
    ["message-extra-key", (record) => { record.messages[0].User = {}; }],
    ["agent-extra-key", (record) => { record.messages[0].Agent.other = true; }],
    ["content-extra-key", (record) => { record.messages[0].Agent.content[0].Text = ""; }],
    ["tool-extra-key", (record) => { toolOf(record).other = true; }],
    ["result-extra-key", (record) => { resultOf(record).other = true; }],
    ["result-content-extra-key", (record) => { resultOf(record).content.other = true; }],
    ["prompt", (record) => { record.lastPromptAt = "2026-09-01"; }],
    ["sequence", (record) => { record.lastSeq = 1; }],
    ["usage", (record) => { record.cumulative_token_usage.input_tokens = 1; }],
    ["request-usage", (record) => { record.request_token_usage.request = {}; }],
    ["cost", (record) => { record.cumulative_cost = 0; }],
    ["unknown-usage", (record) => { delete record.cumulative_token_usage; }],
    ["unknown-request-usage", (record) => { delete record.request_token_usage; }],
    ["record-binding", (record) => { record.acpxRecordId = "other"; }],
    ["workspace-binding", (record) => { record.cwd = "/other"; }],
    ["schema", (record) => { record.schema = "unknown"; }],
  ];
  const cases = [
    { name: "exact-startup", replace: true },
    ...mutations.map(([name, mutate]) => ({ name, mutate })),
    ...mutations.map(([name, afterClose]) => ({ name: `changed-after-close:${name}`, afterClose })),
    ...[undefined, [], ["other"], ["github", "github"], Array.from({ length: 9 }, (_, index) => `server${index}`),
      ["github", "a".repeat(129)], ["github", "bad\nname"], ["github", 1]]
      .map((names, index) => ({ name: `invalid-trusted-descriptors:${index}`, names, changeNames: true })),
    { name: "persisted-allowlist-is-ignored", names: [], changeNames: true,
      mutate: (record) => { record.trustedServerNames = ["github"]; record.acpx.startupServerNames = ["github"]; } },
    { name: "other-error", errorCode: -32602 },
    { name: "unknown-rollout-error", missingSignature: false },
    { name: "untyped-rollout-error", detailCode: "OTHER_FAILURE" },
    { name: "explicit-resume", explicitResume: true },
    { name: "other-agent", agent: "claude" },
    { name: "oneshot", mode: "oneshot" },
    { name: "active-turn", active: true },
    { name: "active-after-close", afterClose: () => {}, activeAfterClose: true },
    { name: "provider-changed-after-close", afterClose: (record) => { record.acpSessionId = "provider:other"; } },
    { name: "fresh-fails-once", freshFails: true },
  ];
  for (const scenario of cases) {
    const old = { sessionKey: "session:startup", acpxRecordId: "session:startup" };
    const fresh = { ...old, fresh: true };
    const missing = Object.assign(new Error("resume failed"), {
      detailCode: scenario.detailCode ?? "SESSION_RESUME_REQUIRED",
      cause: Object.assign(new Error(scenario.missingSignature === false ? "connection lost" : "no rollout found for thread test-thread"),
        { code: scenario.errorCode ?? -32603 }),
    });
    let record = { schema: "acpx.session.v1", acpxRecordId: old.acpxRecordId, acpSessionId: "provider:startup",
      cwd: "/workspace", lastSeq: 0, messages: [startupMessage()], cumulative_token_usage: {}, request_token_usage: {}, acpx: {} };
    scenario.mutate?.(record);
    record = JSON.parse(JSON.stringify(record));
    const originalMessages = structuredClone(record.messages), calls = [];
    let closed = false;
    const runtime = {

      /** Returns the fixture session status observed by the runtime. */ async getStatus() { return { models: { currentModelId: "gpt-6-astra" } }; },
      /** Records the ACP configuration option sent by the client. */ async setConfigOption({ handle }) { if (!handle.fresh || scenario.freshFails) throw missing; },

      /** Releases the fixture session or runtime at this lifecycle boundary. */ async close(input) {
        calls.push("close"); closed = true;
        assert.equal(input.discardPersistentState, undefined, scenario.name);
        scenario.afterClose?.(record);
      },

      /** Creates or reuses the provider session required by this case. */ async ensureSession() {
        calls.push("ensure"); assert.equal(record.acpx.reset_on_next_ensure, true, scenario.name);
        return fresh;
      },
    };
    const operation = applyOrReplaceSessionPreferences(runtime, old,
      { sessionKey: old.sessionKey, agent: scenario.agent ?? "codex", mode: scenario.mode ?? "persistent", cwd: "/workspace",
        ...(scenario.explicitResume ? { resumeSessionId: "provider:startup" } : {}) },
      { model: "gpt-6-astra" },
      { store: { /** Loads the persisted fixture state used by this contract case. */ async load() { return structuredClone(record); },

        /** Persists the fixture state for the next lifecycle step. */ async save(value) { calls.push("save"); record = value; } },
      startupServerNames: scenario.changeNames ? scenario.names : ["orchestra", "github"],
      canReplace: () => !scenario.active && !(closed && scenario.activeAfterClose) });
    if (scenario.replace) {
      assert.equal(await operation, fresh, scenario.name);
      assert.deepEqual(record.messages, originalMessages, "startup metadata is preserved, not deleted");
    } else await assert.rejects(operation, (error) => error === missing, scenario.name);
    assert.deepEqual(calls, scenario.replace || scenario.freshFails ? ["close", "save", "ensure"] :
      scenario.afterClose ? ["close"] : [], scenario.name);
  }
});


test("P10MODELPREFERENCES-01/FR-RUNTIME-006: unsupported controls preserve the provider conversation and name the cause", async () => {
  for (const [preferences, reason] of [[{ effort: "xhigh" }, "EFFORT_CONTROL_UNAVAILABLE"],
    [{ speed: "fast" }, "SPEED_CONTROL_UNAVAILABLE"]]) {
    const runtime = {
      async getStatus() { return { details: { configOptions: [{ id: "model" }] } }; },
      async close() { assert.fail("an unsupported control must not discard history"); },
      async ensureSession() { assert.fail("replacing a conversation cannot add an unsupported control"); },
    };
    await assert.rejects(applyOrReplaceSessionPreferences(runtime, {}, { agent: "codex", mode: "persistent" }, preferences),
      error => error.code === "CONFIGURATION_INVALID" && error.preparationReasonCode === reason);
  }
});

test("P10MODELPREFERENCES-01/UI-157: discovery reads fresh native controls without inheriting another model's options", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-model-controls-"));
  const file = join(root, "controls.json");
  const previous = process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
  process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = file;
  t.after(async () => { if (previous === undefined) delete process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
    else process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = previous; await rm(root, { recursive: true, force: true }); });
  const controls = { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard"] };
  const catalog = { version: 1, modelIds: ["a", "b"], controls: [{ id: "a", controls }] };
  await writeFile(file, JSON.stringify(catalog));
  let source = JSON.stringify(catalog), closed = 0;
  const runtime = {
    async ensureSession() { if (source !== undefined) await writeFile(file, source); return {}; },
    async getStatus() { return { models: { currentModelId: "synthetic-default" }, details: { configOptions: [
      { id: "model", options: [{ value: "a", name: "A" }, { value: "b", name: "B" },
        { value: "synthetic-default", name: "Default absent from native catalog" }, { value: "stale", name: "Stale" }] },
      { id: "reasoning_effort", options: [{ value: "high" }] },
    ] } }; },
    async close() { closed += 1; },
  };
  const result = await readAdvertisedModels(runtime, "codex", root);
  assert.deepEqual(result.models, [{ id: "a", label: "A", controls }, { id: "b", label: "B" }],
    "only native IDs are selectable, including a model whose controls are unknown");
  for (const invalid of [undefined, "invalid JSON", JSON.stringify([{ id: "a", controls }]),
    JSON.stringify({ ...catalog, version: 2 }), JSON.stringify({ ...catalog, modelIds: [] }),
    JSON.stringify({ ...catalog, modelIds: ["a", "a"] }), JSON.stringify({ ...catalog, modelIds: ["bad id"] }),
    JSON.stringify({ ...catalog, controls: [{ id: "stale", controls }] }),
    JSON.stringify({ ...catalog, controls: [{ id: "a", controls: { reasoningEfforts: ["bad value"] } }] }),
    JSON.stringify({ ...catalog, controls: [{ id: "a", controls: { speeds: ["turbo"] } }] }),
    " ".repeat(131073)]) {
    source = invalid;
    const before = closed;
    await assert.rejects(readAdvertisedModels(runtime, "codex", root), /MODEL_DISCOVERY_INVALID/u);
    assert.equal(closed, before + 1, "unproven discovery always discards its disposable session");
  }
  delete process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
  await assert.rejects(readAdvertisedModels(runtime, "codex", root), /MODEL_DISCOVERY_INVALID/u);
});
