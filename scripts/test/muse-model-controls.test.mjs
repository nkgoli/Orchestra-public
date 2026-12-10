/** FR-RUNTIME-006/UI-157: Muse control discovery negotiates each model without inference. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readAdvertisedModels } from "../../integrations/acp/runtime-host/advertised-models.js";

const choices = [
  { value: "muse-wonder-1.0", name: "Muse Wonder", description: "Current native model" },
  { value: "muse-spark-1.3", name: "Muse Spark 1.3" },
  { value: "muse-spark-1.2", name: "Muse Spark 1.2" },
];
const withMax = ["default", "minimal", "low", "medium", "high", "xhigh", "max"];
const withoutMax = withMax.filter(value => value !== "max");

/** A session-local model selector; every operation is recorded and inference fails. */
function fixture({ catalogs = { "muse-wonder-1.0": withMax, "muse-spark-1.3": withMax, "muse-spark-1.2": withoutMax },
  advertised = choices, currentModel = "muse-wonder-1.0", failSelection, failStatus, ignoredSelection = false } = {}) {
  const handle = Object.freeze({ id: "disposable-muse-discovery" });
  const calls = [];
  let selected = currentModel;
  return {
    calls, handle,
    runtime: {
      async ensureSession(options) { calls.push({ method: "ensureSession", options }); return handle; },
      async getStatus({ handle: requested }) {
        assert.equal(requested, handle); calls.push({ method: "getStatus", selected });
        if (selected === failStatus) throw new Error("fixture-status-failed");
        const efforts = catalogs[selected];
        return { models: { currentModelId: selected, availableModelIds: advertised.map(model => model.value) },
          details: { configOptions: [
            { id: "model", currentValue: selected, options: advertised },
            ...(efforts === undefined ? [] : [{ id: "reasoning_effort", currentValue: "default", options: efforts.map(value => ({ value, name: value })) }]),
          ] } };
      },
      async setConfigOption(input) {
        assert.equal(input.handle, handle); assert.equal(input.key, "model");
        calls.push({ method: "setConfigOption", key: input.key, value: input.value });
        if (input.value === failSelection) throw new Error("fixture-selection-failed");
        if (!ignoredSelection) selected = input.value;
      },
      async close(options) { assert.equal(options.handle, handle); calls.push({ method: "close", options }); },
      async prompt() { calls.push({ method: "prompt" }); throw new Error("Discovery must not prompt a model"); },
    },
  };
}

/** Every acquired discovery session is closed and cannot retain the selected native model. */
function assertClosed(f) {
  assert.equal(f.calls.at(-1).method, "close");
  assert.deepEqual(f.calls.at(-1).options, { handle: f.handle, reason: "orchestra-model-discovery-complete", discardPersistentState: true });
  assert.equal(f.calls.filter(call => call.method === "close").length, 1);
  assert.equal(f.calls.some(call => call.method === "prompt"), false);
}

test("P10MUSE-10: every Muse model retains its own exact reasoning tiers without prompts or global writes", async () => {
  const f = fixture();
  const result = await readAdvertisedModels(f.runtime, "muse", "/isolated/discovery");
  assert.deepEqual(result, { models: [
    { id: "muse-wonder-1.0", label: "Muse Wonder", description: "Current native model", controls: { reasoningEfforts: withMax } },
    { id: "muse-spark-1.3", label: "Muse Spark 1.3", controls: { reasoningEfforts: withMax } },
    { id: "muse-spark-1.2", label: "Muse Spark 1.2", controls: { reasoningEfforts: withoutMax } },
  ] });
  assert.deepEqual(f.calls.filter(call => call.method === "setConfigOption"), [
    { method: "setConfigOption", key: "model", value: "muse-spark-1.3" },
    { method: "setConfigOption", key: "model", value: "muse-spark-1.2" },
  ]);
  assert.equal(f.calls[0].options.mode, "oneshot");
  assert.equal(f.calls[0].options.agent, "muse");
  assert.equal(f.calls[0].options.cwd, "/isolated/discovery");
  assert.match(f.calls[0].options.sessionKey, /^orchestra:model-discovery:muse:/);
  assert.ok(f.calls.every(call => ["ensureSession", "getStatus", "setConfigOption", "close"].includes(call.method)));
  assertClosed(f);
});

test("P10MUSE-10: absent controls stay absent and invalid or duplicate choices are never negotiated", async () => {
  const f = fixture({ catalogs: { "muse-spark-1.2": ["low"] }, advertised: [...choices,
    { value: "muse-spark-1.2", name: "Duplicate" }, { value: "bad model id", name: "Invalid" }] });
  const { models } = await readAdvertisedModels(f.runtime, "muse", "/isolated/discovery");
  assert.equal(models.length, 3);
  assert.equal(models[0].controls, undefined);
  assert.equal(models[1].controls, undefined);
  assert.deepEqual(models[2].controls, { reasoningEfforts: ["low"] });
  assert.equal(models.some(model => model.controls?.speeds !== undefined), false);
  assert.deepEqual(f.calls.filter(call => call.method === "setConfigOption").map(call => call.value), ["muse-spark-1.3", "muse-spark-1.2"]);
  assertClosed(f);
});

test("P10MUSE-10: negotiation or refreshed-status failure closes the session and rejects an incomplete catalog", async () => {
  for (const failure of ["failSelection", "failStatus"]) {
    const f = fixture({ [failure]: "muse-spark-1.2" });
    await assert.rejects(readAdvertisedModels(f.runtime, "muse", "/isolated/discovery"), /fixture-(?:selection|status)-failed/);
    assertClosed(f);
  }
});

test("P10MUSE-10: a model setter that did not apply exactly cannot lend another model's controls", async () => {
  const f = fixture({ ignoredSelection: true });
  await assert.rejects(readAdvertisedModels(f.runtime, "muse", "/isolated/discovery"), /MODEL_DISCOVERY_INVALID/);
  assertClosed(f);
});

test("P10MUSE-10: other providers retain their current-model inventory and never change discovery models", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-muse-catalog-contract-"));
  const file = join(root, "native-codex-models.json"), previous = process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
  process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = file;
  try {
    for (const agent of ["claude", "copilot", "codex"]) {
      const f = fixture(), ensure = f.runtime.ensureSession;
      f.runtime.ensureSession = async options => {
        const handle = await ensure(options);
        // Codex discovery requires its correlated native model/list receipt,
        // written after the host removes any earlier process's inventory.
        if (agent === "codex") await writeFile(file, JSON.stringify({ version: 1,
          modelIds: choices.map(choice => choice.value), controls: [] }));
        return handle;
      };
      const { models } = await readAdvertisedModels(f.runtime, agent, "/isolated/discovery", async () => []);
      assert.equal(models.length, 3);
      assert.equal(models[1].controls, undefined);
      assert.equal(models[2].controls, undefined);
      assert.equal(f.calls.some(call => call.method === "setConfigOption"), false);
      assertClosed(f);
    }
  } finally {
    if (previous === undefined) delete process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE;
    else process.env.ORCHESTRA_ACP_MODEL_CONTROLS_FILE = previous;
    await rm(root, { recursive: true, force: true });
  }
});
