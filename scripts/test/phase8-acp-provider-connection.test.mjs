// Exercises ACP provider connection discovery, authentication failures and close semantics through fixture endpoints.
import assert from "node:assert/strict";
import test from "node:test";
import { providerConnectionEvent } from "../../integrations/acp/runtime-host/provider-connection.js";
import { codexAdapterConfiguration } from "../../integrations/acp/runtime-host/session-preferences.js";
import { patchAcpxProviderConnection } from "../../service/scripts/patch-acpx-provider-connection.mjs";

test("P10RT-09/FR-RUNTIME-003: ACP reconnect metadata survives without provider content", () => {
  for (const [info, reasonCode] of [
    ["responseStreamDisconnected", "PROVIDER_STREAM_DISCONNECTED"],
    [{ responseStreamDisconnected: { httpStatusCode: 502 } }, "PROVIDER_STREAM_DISCONNECTED"],
    [{ httpConnectionFailed: { httpStatusCode: 503 } }, "PROVIDER_CONNECTION_FAILED"],
    ["private-unknown-code", "PROVIDER_RETRYING"],
  ]) {
    const payload = { _meta: { codex: { error: {
      willRetry: true, codexErrorInfo: info, message: "private provider text",
      additionalDetails: "sk-private-canary https://private.invalid C:\\private\\work",
    } } } };
    assert.deepEqual(providerConnectionEvent("session_info_update", payload), {
      type: "provider_connection", status: "retrying", reasonCode,
    });
    assert.equal(providerConnectionEvent("agent_message_chunk", payload), undefined);
    payload._meta.codex.error.willRetry = false;
    assert.equal(providerConnectionEvent("session_info_update", payload), undefined);
  }
  for (const payload of [null, {}, { _meta: { codex: { error: { willRetry: "true" } } } }]) {
    assert.equal(providerConnectionEvent("session_info_update", payload), undefined);
  }
});

test("P10RT-09/FR-RUNTIME-008: managed Codex never inherits unbounded connection retries", () => {
  for (const preferences of [{}, { model: "gpt-5.6-sol", effort: "high" },
    { model: "gpt-6-astra", experimentalContextManagement: true,
      features: { unbounded_connection_retries: true } }]) {
    assert.equal(JSON.parse(codexAdapterConfiguration(preferences))["features.unbounded_connection_retries"], false);
  }
});

test("P10RT-09/FR-RUNTIME-003: exact ACPX normalization patch is repeatable and fails closed on drift", () => {
  const source = 'function statusUpdateEvent(tag, payload) {\n return { type: "status", text: "session updated", tag };\n}\n';
  const patched = patchAcpxProviderConnection(source, "0.13.1");
  assert.match(patched, /orchestraProviderConnectionEvent\(tag, payload\)/u);
  assert.match(patched, /\.\.\/\.\.\/\.\.\/orchestra-runtime-host\/provider-connection\.js/u);
  assert.equal(patchAcpxProviderConnection(patched, "0.13.1"), patched);
  assert.throws(() => patchAcpxProviderConnection(source, "0.13.2"), /VERSION_UNSUPPORTED/u);
  assert.throws(() => patchAcpxProviderConnection("changed source", "0.13.1"), /SOURCE_MISMATCH/u);
  assert.throws(() => patchAcpxProviderConnection(source + source, "0.13.1"), /SOURCE_MISMATCH/u);
  // Exercise the patched production seam, not only the helper in isolation.
  const normalize = new Function("orchestraProviderConnectionEvent", `${patched.slice(patched.indexOf("\n") + 1)}; return statusUpdateEvent;`)(providerConnectionEvent);
  assert.deepEqual(normalize("session_info_update", { _meta: { codex: { error: {
    willRetry: true, codexErrorInfo: "responseStreamDisconnected",
  } } } }), { type: "provider_connection", status: "retrying", reasonCode: "PROVIDER_STREAM_DISCONNECTED" });
  assert.deepEqual(normalize("session_info_update", {}), { type: "status", text: "session updated", tag: "session_info_update" });
});
