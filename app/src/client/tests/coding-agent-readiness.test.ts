/** Checks readiness polling termination, explicit provider refresh, and validation of runtime/model observations. */

import { it, expect, vi } from "vitest";
import { CodingAgentReadinessClient } from "../coding-agent-readiness.js";
import { assertUICase } from "../../tests/scenario-case.js";

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "runtime-readiness-session-token-0001",
  contractVersion: "1.0.0",
  serviceVersion: "1.0.0",
  instanceId: "instance-1",
};

/** Encodes a scripted readiness projection as a successful JSON response. */
function response(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

it("UI-157/NFR-MNT-001: coding-agent-readiness scenario", async () => {
  await assertUICase("FR-RUNTIME-006: desktop reconnect sends only an authenticated notification and never polls", async () => {
    const fetchPort = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(response({ runtimes: [], discovering: true }));
    const client = new CodingAgentReadinessClient(bootstrap, fetchPort);
    const listener = vi.fn();
    const stop = client.subscribe(listener);
    const { signal } = new AbortController();
    try {
      await expect(client.reconnect(signal)).resolves.toBeUndefined();
      const [url, init] = fetchPort.mock.calls[0] as [URL, RequestInit];
      expect(url.href).toBe("http://127.0.0.1:49152/runtime/coding-agents/reconnect");
      expect(init).toMatchObject({ method: "POST", cache: "no-store", credentials: "omit", redirect: "error", signal });
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).get("x-orchestra-session")).toBe(bootstrap.sessionAuthorization);
      await expect(client.reconnect(signal)).rejects.toThrow("CODING_AGENT_RECONNECT_REFUSED");
      expect(listener).not.toHaveBeenCalled();
      expect(fetchPort).toHaveBeenCalledTimes(2);
    } finally { stop(); }
  }, { before: [], after: [] });
  await assertUICase("P10MUSE-03/UI-157/FR-RUNTIME-006: Muse ACP readiness preserves announced models and controls", async () => {
    const runtimes = [{ runtimeKind: "muse-code-cli", executionBackendId: "acp-runtime", connectionMode: "managedRuntime",
      displayName: "Muse Code", state: "available", reason: "authenticated", version: "1.4.6",
      models: [{ id: "announced-fixture-model", label: "Announced model", availability: "admitted",
        controls: { reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" } }] }];
    const client = new CodingAgentReadinessClient(bootstrap, vi.fn(async () => response({ runtimes })));
    expect(await client.observe()).toEqual(runtimes);
  }, { before: [], after: [] });
  await assertUICase("UI-157: an unrelated check leaves deferred and settled routes alone; each provider reports its own transitions", async () => {
    const initial = { runtimeKind: "codex-cli", displayName: "Codex", state: "unavailable", reason: "backendUnavailable" };
    const other = { ...initial, runtimeKind: "muse-code-cli", state: "notInstalled", reason: "notInstalled", discoveryState: "checked" };
    const fetchPort = vi.fn();
    const client = new CodingAgentReadinessClient(bootstrap, fetchPort);
    for (const discoveryState of ["notChecked", "checking", "checked"]) {
      const current = discoveryState === "checked" ? { ...initial, state: "available", reason: "authenticated", discoveryState } : { ...initial, discoveryState };
      fetchPort.mockResolvedValueOnce(response({ discovering: true, runtimes: [current, other] }));
      expect(await client.observe()).toEqual([current, other]);
    }
    fetchPort.mockResolvedValueOnce(response({ runtimes: [{ ...initial, discoveryState: "unknown" }] }));
    await expect(client.observe()).rejects.toThrow("CODING_AGENT_READINESS_RESPONSE_INVALID");
  }, { before: [], after: [] });
  await assertUICase("UI-157: startup observations settle without refreshing providers and stop polling after readiness or unsubscribe", async () => {
    vi.useFakeTimers();
    try {
      const pending = { runtimes: [{ runtimeKind: "codex-cli", displayName: "Codex", state: "notInstalled", reason: "notInstalled" }], discovering: true };
      const ready = { runtimes: [{ runtimeKind: "codex-cli", displayName: "Codex", state: "available", reason: "authenticated" }], discovering: false };
      const fetchPort = vi.fn().mockResolvedValueOnce(response(pending)).mockImplementation(async () => response(ready));
      const client = new CodingAgentReadinessClient(bootstrap, fetchPort);
      const listener = vi.fn(), unsubscribe = client.subscribe(listener);
      await client.observe();
      expect(listener).toHaveBeenLastCalledWith([{ ...pending.runtimes[0], startupPending: true }]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listener).toHaveBeenLastCalledWith(ready.runtimes);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetchPort).toHaveBeenCalledTimes(2);
      expect(fetchPort.mock.calls.every(([url, init]) => (url as URL).pathname === "/runtime/coding-agents" && init.method === "GET")).toBe(true);
      fetchPort.mockImplementation(async () => response(pending));
      await client.observe();
      unsubscribe();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchPort).toHaveBeenCalledTimes(3);
      let settled = false;
      const slowFetch = vi.fn().mockImplementation(async () => response(settled ? ready : pending));
      const slowClient = new CodingAgentReadinessClient(bootstrap, slowFetch);
      const slowListener = vi.fn();
      const stop = slowClient.subscribe(slowListener);
      await slowClient.observe();
      await vi.advanceTimersByTimeAsync(125_000);
      expect(slowFetch.mock.calls.length).toBeGreaterThan(12);
      settled = true;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(slowListener).toHaveBeenLastCalledWith(ready.runtimes);
      const completedCalls = slowFetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(slowFetch).toHaveBeenCalledTimes(completedCalls);
      stop();
    } finally { vi.useRealTimers(); }
  }, { before: [], after: [] });
  {
    await assertUICase("reads and explicitly refreshes the authenticated service projection", async () => {
        const payload = {
          runtimes: [
            {
              runtimeKind: "codex-cli",
              displayName: "Codex",
              state: "available",
              reason: "authenticated",
              version: "0.145.0",
              configuredModel: "gpt-5.6-sol",
            },
            {
              runtimeKind: "codex-cli",
              executionBackendId: "acp-runtime",
              connectionMode: "managedRuntime",
              displayName: "ACP · Codex",
              state: "unavailable",
              reason: "backendNotConfigured",
            },
            {
              runtimeKind: "ollama-local",
              executionBackendId: "acp-runtime",
              connectionMode: "managedRuntime",
              displayName: "ACP · Ollama (Local)",
              state: "available",
              reason: "authenticated",
              configuredModel: "orchestra-qwen3.6:35b-a3b-16k",
              models: [
                {
                  statusDetail: "Ollama reports no tool support; agent tool calls may fail.",
                  hosting: "local",
                  id: "orchestra-qwen3.6:35b-a3b-16k",
                  label: "Qwen 3.6 35B A3B",
                  availability: "admitted",
                  quality: "experimental",
                  contextWindowTokens: 16_384,
                },
              ],
            },
          ],
        };
        const fetchPort = vi.fn().mockImplementation(async () => response(payload));
        const client = new CodingAgentReadinessClient(bootstrap, fetchPort);

        expect(await client.observe()).toEqual(payload.runtimes);
        expect(await client.refresh()).toEqual(payload.runtimes);
        for (const hosting of ["cloud", undefined]) {
          const changed = structuredClone(payload);
          Object.assign(changed.runtimes[2]!.models![0]!, { hosting });
          fetchPort.mockResolvedValueOnce(response(changed));
          expect((await client.observe())[2]!.models![0]!.hosting).toBe(hosting);
        }
        for (const hosting of ["remote", null, true]) {
          const changed = structuredClone(payload);
          Object.assign(changed.runtimes[2]!.models![0]!, { hosting });
          fetchPort.mockResolvedValueOnce(response(changed));
          await expect(client.observe()).rejects.toThrow("CODING_AGENT_READINESS_RESPONSE_INVALID");
        }
        const retired = structuredClone(payload);
        retired.runtimes[0]!.runtimeKind = "llamacpp-local";
        fetchPort.mockResolvedValueOnce(response(retired));
        await expect(client.observe()).rejects.toThrow("CODING_AGENT_READINESS_RESPONSE_INVALID");
        expect("prewarm" in client).toBe(false);
        const [getUrl, getInit] = fetchPort.mock.calls[0] as [URL, RequestInit];
        const [postUrl, postInit] = fetchPort.mock.calls[1] as [URL, RequestInit];
        expect(getUrl.pathname).toBe("/runtime/coding-agents");
        expect(getInit.method).toBe("GET");
        expect(postUrl.pathname).toBe("/runtime/coding-agents/refresh");
        expect(postInit.method).toBe("POST");
        expect(new Headers(postInit.headers).get("x-orchestra-session")).toBe(
          bootstrap.sessionAuthorization,
        );
        expect(postInit.credentials).toBe("omit");
      }, { before: [], after: [] });

    await assertUICase("fails closed on invented readiness states", async () => {
        const client = new CodingAgentReadinessClient(
          bootstrap,
          vi.fn().mockResolvedValue(
            response({
              runtimes: [
                {
                  runtimeKind: "codex-cli",
                  displayName: "Codex",
                  state: "probablyReady",
                  reason: "authenticated",
                },
              ],
            }),
          ),
        );
        await expect(client.observe()).rejects.toThrow(
          "CODING_AGENT_READINESS_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("fails closed on an unbounded configured model", async () => {
        const client = new CodingAgentReadinessClient(
          bootstrap,
          vi.fn().mockResolvedValue(
            response({
              runtimes: [
                {
                  runtimeKind: "codex-cli",
                  displayName: "Codex",
                  state: "available",
                  reason: "authenticated",
                  configuredModel: "x".repeat(129),
                },
              ],
            }),
          ),
        );
        await expect(client.observe()).rejects.toThrow(
          "CODING_AGENT_READINESS_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });

    await assertUICase("fails closed on an invented local-model admission state", async () => {
        const client = new CodingAgentReadinessClient(
          bootstrap,
          vi.fn().mockResolvedValue(
            response({
              runtimes: [
                {
                  runtimeKind: "ollama-local",
                  displayName: "ACP · Ollama (Local)",
                  state: "available",
                  reason: "authenticated",
                  models: [
                    {
                      id: "qwen3.6:35b-a3b",
                      label: "Qwen 3.6",
                      availability: "installed",
                    },
                  ],
                },
              ],
            }),
          ),
        );
        await expect(client.observe()).rejects.toThrow(
          "CODING_AGENT_READINESS_RESPONSE_INVALID",
        );
      }, { before: [], after: [] });
  }
}, 120_000);
