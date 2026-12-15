/** Checks non-secret account state, endpoint discovery metadata, and bounded model preferences. */

import assert from "node:assert/strict";
import { parseModelControls, parseExecutionFailure } from "@orchestra/schemas/wire/runtime";
import * as wire from "@orchestra/schemas/wire";
import { diffSchema } from "../../scripts/check-schema-compat.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates additive profile data, refuses sensitive extra profile fields, and requires credential references to include vault versions. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(fileURLToPath(new URL(
    "../provider-account/provider-account-registry.v1.schema.json",
    import.meta.url,
  )), "utf8"));
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);

  const valid = {
    id: "provider-accounts:local-user",
    tenantId: "local",
    subjectId: "local-user",
    version: 1,
    profiles: [{
      id: "provider-profile:1",
      providerKind: "openai",
      runtimeKind: "codex-cli",
      label: "Work account",
      accountHint: "work",
      authenticationMethod: "oauth",
      driverId: "codex.subscription",
      state: "awaitingHuman",
      reason: "awaitingHuman",
      credentialPosture: "notApplicable",
      revision: 2,
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:01:00.000Z",
      activeSession: {
        id: "provider-auth-session:1",
        state: "awaitingHuman",
        createdAt: "2026-08-30T00:01:00.000Z",
        expiresAt: "2026-08-30T00:16:00.000Z"
      }
    }],
    removals: []
  };

  await assertContractCase("ADR-119/NFR-SEC-001: non-secret provider profile state is additive and valid", () => {
    assert.equal(validate(valid), true, JSON.stringify(validate.errors));
    const muse = { ...valid, profiles: [{ ...valid.profiles[0], providerKind: "muse", runtimeKind: "muse-code-cli", driverId: "muse.subscription" }],
      modelPreferences: [{ runtimeKind: "muse-code-cli", enabledModelIds: ["announced-fixture-model"], defaultModelId: "announced-fixture-model" }],
      modelCatalogs: ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "openrouter-api"].map(runtimeKind => ({
        runtimeKind, observedAt: "2026-10-12T00:00:00.000Z", models: [{ id: "announced-fixture-model", label: "Announced model" }],
      })) };
    assert.equal(validate(muse), true, JSON.stringify(validate.errors));
    const previous = structuredClone(schema);
    previous.properties.modelPreferences.maxItems = 9;
    previous.properties.modelCatalogs.maxItems = 4;
    for (const enumeration of [previous.$defs.profile.properties.providerKind.enum,
      previous.$defs.profile.properties.runtimeKind.enum, previous.properties.modelPreferences.items.properties.runtimeKind.enum,
      previous.properties.modelCatalogs.items.properties.runtimeKind.enum]) {
      for (const value of ["muse", "muse-code-cli"]) {
        const index = enumeration.indexOf(value); if (index !== -1) enumeration.splice(index, 1);
      }
    }
    assert.deepEqual(diffSchema(previous, schema), [], "Muse adds identities and capacity without narrowing existing records");
  });

  await assertContractCase("ADR-236/NFR-COMP-001: user-run endpoints add bounded metadata without changing legacy profiles", () => {
    const endpoint = { baseUrl: "http://127.0.0.1:8080/v1", observedAt: "2026-09-18T00:00:00.000Z",
      models: [{ id: `custom-${"a".repeat(48)}`, upstreamId: "C:\\models\\served.gguf", label: "Served", contextWindowTokens: 196608, tools: true }] };
    const custom = { ...valid, profiles: [{ ...valid.profiles[0], providerKind: "custom", runtimeKind: "custom-api",
      authenticationMethod: "local", driverId: "custom.api", customEndpoint: endpoint }] };
    assert.equal(validate(custom), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...custom, profiles: [{ ...custom.profiles[0], customEndpoint: { ...endpoint, apiKey: "forbidden" } }] }), false);
    assert.equal(validate({ ...custom, profiles: [{ ...custom.profiles[0], customEndpoint: { ...endpoint,
      models: [{ ...endpoint.models[0], contextWindowTokens: 0 }] } }] }), false);
    // ADR-411: an API account records its kind and how many listed models discovery left out.
    const account = { ...custom, profiles: [{ ...custom.profiles[0], authenticationMethod: "apiKey", credentialRef: "credential:api-key",
      vaultVersion: 1, customEndpoint: { ...endpoint, kind: "api", omittedModels: 12 } }] };
    assert.equal(validate(account), true, JSON.stringify(validate.errors));
    for (const change of [{ kind: "remote" }, { omittedModels: 0 }, { omittedModels: 1.5 }]) {
      assert.equal(validate({ ...account, profiles: [{ ...account.profiles[0], customEndpoint: { ...account.profiles[0].customEndpoint, ...change } }] }), false);
    }
    assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  });

  await assertContractCase("P10PA-05/NFR-COMP-001: model preferences are an optional additive bounded projection", () => {
    const current = { ...valid, modelPreferences: [{ runtimeKind: "codex-cli", enabledModelIds: ["", "gpt-6-astra"], defaultModelId: "gpt-6-astra" }] };
    assert.equal(validate(current), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...current, modelPreferences: [{ ...current.modelPreferences[0], token: "forbidden" }] }), false);
    assert.equal(validate({ ...current, modelPreferences: [{ ...current.modelPreferences[0], enabledModelIds: ["", ""] }] }), false);
    for (const runtimeKind of ["ollama-local", "openrouter-api"]) {
      const preferences = { runtimeKind, enabledModelIds: [], defaultModelId: "" };
      assert.equal(validate({ ...valid, modelPreferences: [preferences] }), true, JSON.stringify(validate.errors));
      preferences.enabledModelIds = Array.from({ length: 4096 }, (_, i) => `provider/model-${i}`);
      assert.equal(validate({ ...valid, modelPreferences: [preferences] }), true, JSON.stringify(validate.errors));
      preferences.enabledModelIds.push("provider/too-many");
      assert.equal(validate({ ...valid, modelPreferences: [preferences] }), false);
    }
  });

  await assertContractCase("NFR-COMP-001: the runtime subpath shares the original detached parsers and recovery constraints", () => {
    assert.equal(wire.parseModelControls, parseModelControls);
    assert.equal(wire.parseExecutionFailure, parseExecutionFailure);
    const failure = { version: 1, stage: "reporting", cause: "AGENT_BRIDGE_UPDATE_MISSING", effect: "completed",
      recovery: "continueReporting", identity: { taskId: "task-1", attemptId: "attempt-1" } };
    const parsed = parseExecutionFailure(failure);
    assert.deepEqual(parsed, failure);
    assert.notEqual(parsed.identity, failure.identity);
    assert.throws(() => parseExecutionFailure({ ...failure, effect: "uncertain" }), /EXECUTION_FAILURE_INVALID/u);
    assert.throws(() => parseExecutionFailure({ ...failure, prompt: "forbidden" }), /EXECUTION_FAILURE_INVALID/u);
  });

  await assertContractCase("P10MODELREFRESH-01/NFR-SEC-001: saved discovery snapshots are bounded metadata without credentials", () => {
    const current = { ...valid, modelCatalogs: [{ runtimeKind: "codex-cli", observedAt: "2026-09-23T00:00:00.000Z",
      models: [{ id: "gpt-6-sol", label: "GPT-6 Sol", description: "Available" }] }] };
    assert.equal(validate(current), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...current, modelCatalogs: [{ ...current.modelCatalogs[0], models: [{ ...current.modelCatalogs[0].models[0], apiKey: "forbidden" }] }] }), false);
    assert.equal(validate({ ...current, modelCatalogs: [{ ...current.modelCatalogs[0], runtimeKind: "custom-api" }] }), false);
    const controls = { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard", "fast"] };
    const withControls = { ...current, modelCatalogs: [{ ...current.modelCatalogs[0],
      models: [{ ...current.modelCatalogs[0].models[0], controls }] }] };
    assert.equal(validate(withControls), true, JSON.stringify(validate.errors));
    const parsed = parseModelControls(controls);
    assert.deepEqual(parsed, controls);
    assert.notEqual(parsed.reasoningEfforts, controls.reasoningEfforts);
    for (const invalid of [{ ...controls, token: "secret" }, { reasoningEfforts: ["low", "low"] },
      { speeds: ["turbo"] }, { reasoningEfforts: ["low"], defaultReasoningEffort: "ultra" }]) {
      assert.throws(() => parseModelControls(invalid), /MODEL_CONTROLS_INVALID/u);
    }
    const shared = JSON.parse(readFileSync(new URL("../wire/model-controls.v1.schema.json", import.meta.url), "utf8"));
    delete shared.$schema; delete shared.$id; delete shared.title;
    assert.deepEqual(schema.properties.modelCatalogs.items.properties.models.items.properties.controls, shared);
    const previous = structuredClone(schema);
    delete previous.properties.modelCatalogs.items.properties.models.items.properties.controls;
    assert.deepEqual(diffSchema(previous, schema), [], "catalog controls are an optional additive evolution");
  });

  await assertContractCase("ADR-119/NFR-PRV-001: secret, browser, executable, and Task fields are impossible", () => {
    for (const forbidden of [
      "token",
      "apiKey",
      "authorizationUrl",
      "authorizationCode",
      "deviceCode",
      "cookie",
      "providerOutput",
      "executablePath",
      "environment",
      "taskId",
      "agentId"
    ]) {
      const candidate = structuredClone(valid);
      candidate.profiles[0][forbidden] = "must-not-persist";
      assert.equal(validate(candidate), false, forbidden);
    }
  });

  await assertContractCase("ADR-119/NFR-SEC-001: credential reference and vault version are inseparable", () => {
    const missingVersion = structuredClone(valid);
    missingVersion.profiles[0].credentialRef = "credential:1";
    assert.equal(validate(missingVersion), false);
    const complete = structuredClone(valid);
    complete.profiles[0].credentialRef = "credential:1";
    complete.profiles[0].vaultVersion = 1;
    assert.equal(validate(complete), true, JSON.stringify(validate.errors));
  });
}
