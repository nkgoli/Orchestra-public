/** Checks NVIDIA credential verification and the authenticated local proxy with scripted upstream responses. */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  NVIDIA_KIMI_MODEL,
  NvidiaKimiAdapterError,
  runNvidiaKimiProviderAdapter,
  providerVerificationExitCode,
  providerVerificationFailure,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies fixed-model requests, streaming byte preservation, and typed errors that exclude provider bodies and credentials. */
export async function verifyContract() {

  /** Feeds fixture credential bytes through stdin, matching the native adapter handoff. */
  function secretInput(value = "nvapi-fake-credential") {
    const input = new PassThrough();
    input.end(value);
    return input;
  }

  await assertContractCase("ADR-136/FR-RUNTIME-001: credential verification uses the fixed NVIDIA model without exposing the key", async () => {
    let observed;
    await runNvidiaKimiProviderAdapter("verify", {
      stdin: secretInput(),
      fetchImpl: async (url, init) => {
        observed = { url, init };
        return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    assert.equal(observed.url, "https://integrate.api.nvidia.com/v1/chat/completions");
    assert.equal(observed.init.headers.Authorization, "Bearer nvapi-fake-credential");
    const body = JSON.parse(observed.init.body);
    assert.equal(body.model, NVIDIA_KIMI_MODEL);
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1);
    assert.equal(observed.init.redirect, "error");
  });

  await assertContractCase("UI-157/FR-RUNTIME-009: API tests distinguish rejected keys, provider failures and timeouts with no raw output", async () => {
    for (const [status, exitCode] of [[401, 21], [403, 21], [429, 22], [500, 25]]) {
      await assert.rejects(runNvidiaKimiProviderAdapter("verify", { stdin: secretInput(),
        fetchImpl: async () => new Response("secret-provider-payload", { status }) }),
      error => providerVerificationExitCode(error) === exitCode && !String(error).includes("secret-provider-payload"));
    }
    for (const [name, exitCode] of [["TimeoutError", 23], ["TypeError", 24]]) {
      await assert.rejects(runNvidiaKimiProviderAdapter("verify", { stdin: secretInput(),
        fetchImpl: async () => { throw Object.assign(new Error("secret-provider-payload"), { name }); } }),
      error => providerVerificationExitCode(error) === exitCode);
    }
    for (const code of ["PROVIDER_REQUEST_TIMEOUT", "PROVIDER_RATE_LIMITED", "NATIVE_CREDENTIAL_BROKER_TIMEOUT", "NATIVE_CREDENTIAL_ADAPTER_REJECTED", "secret-canary"]) {
      const observation = providerVerificationFailure({ code }, "test-runtime");
      assert.equal(observation.authenticationState, "unavailable");
      assert.doesNotMatch(JSON.stringify(observation), /secret-canary/);
    }
    assert.equal(providerVerificationFailure({ code: "PROVIDER_AUTHENTICATION_REJECTED" }, "test-runtime").authenticationState, "signedOut");
    assert.equal(providerVerificationExitCode(new Error("OPENROUTER_AUTHENTICATION_HTTP_401")), 21);
    assert.equal(providerVerificationExitCode(new Error("OPENROUTER_AUTHENTICATION_HTTP_503")), 25);
    assert.equal(providerVerificationExitCode(new Error("secret-canary")), 1);
  });

  await assertContractCase("ADR-136/NFR-SEC-001: invalid and rejected credentials fail with closed typed codes", async () => {
    await assert.rejects(
      runNvidiaKimiProviderAdapter("verify", { stdin: secretInput("not-a-key") }),
      (error) => error instanceof NvidiaKimiAdapterError &&
        error.code === "NVIDIA_API_KEY_INVALID",
    );
    await assert.rejects(
      runNvidiaKimiProviderAdapter("verify", {
        stdin: secretInput(),
        fetchImpl: async () => new Response("unauthorized", { status: 401 }),
      }),
      (error) => error instanceof NvidiaKimiAdapterError &&
        error.code === "NVIDIA_AUTHENTICATION_REJECTED",
    );
  });

  await assertContractCase("ADR-136/FR-RUNTIME-001: the loopback proxy preserves streaming bytes and keeps the provider key from its caller", async () => {
    const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000001";
    const readiness = Promise.withResolvers();
    let upstream;
    const adapter = runNvidiaKimiProviderAdapter("serve", {
      stdin: secretInput(),
      adapterInstanceId: routeToken,
      stdout: {

        /** Resolves the fixture readiness promise from the adapter announcement. */
        write(value) {
          readiness.resolve(JSON.parse(String(value)));
          return true;
        },
      },
      fetchImpl: async (url, init) => {
        upstream = { url, init };
        return new Response(
          'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
            "data: [DONE]\n\n",
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    const ready = await readiness.promise;
    const requestBody = JSON.stringify({
      model: NVIDIA_KIMI_MODEL,
      messages: [{ role: "user", content: "test" }],
      stream: true,
    });
    const response = await fetch(`http://127.0.0.1:${ready.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${routeToken}`,
        "Content-Type": "application/json",
      },
      body: requestBody,
    });
    const responseText = await response.text();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(upstream.init.headers.Authorization, "Bearer nvapi-fake-credential");
    assert.equal(upstream.init.body, requestBody);
    assert.equal(responseText,
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"done"}}]}\n\n' +
        "data: [DONE]\n\n");

    const unauthorized = await fetch(`http://127.0.0.1:${ready.port}/health`);
    assert.equal(unauthorized.status, 401);
    await fetch(`http://127.0.0.1:${ready.port}/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${routeToken}` },
    });
    await adapter;
  });

  await assertContractCase("ADR-136/NFR-PRV-001: provider error bodies are replaced by generic typed failures", async () => {
    const routeToken = "provider-adapter-00000000-0000-4000-8000-000000000002";
    const readiness = Promise.withResolvers();
    const adapter = runNvidiaKimiProviderAdapter("serve", {
      stdin: secretInput(),
      adapterInstanceId: routeToken,
      stdout: {

        /** Resolves the fixture readiness promise from the adapter announcement. */
        write(value) {
          readiness.resolve(JSON.parse(String(value)));
          return true;
        },
      },
      fetchImpl: async () => new Response("provider-canary-sensitive-body", {
        status: 401,
        headers: { "Content-Type": "text/plain" },
      }),
    });
    const ready = await readiness.promise;
    const response = await fetch(`http://127.0.0.1:${ready.port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${routeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: NVIDIA_KIMI_MODEL,
        messages: [{ role: "user", content: "test" }],
        stream: true,
      }),
    });
    const responseText = await response.text();

    assert.equal(response.status, 401);
    assert.match(responseText, /NVIDIA_AUTHENTICATION_REJECTED/u);
    assert.equal(responseText.includes("provider-canary-sensitive-body"), false);
    assert.equal(responseText.includes("nvapi-fake-credential"), false);

    await fetch(`http://127.0.0.1:${ready.port}/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${routeToken}` },
    });
    await adapter;
  });
}
