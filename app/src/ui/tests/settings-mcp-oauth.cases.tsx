/** UI-157/FR-TOOL-004: OAuth is browser sign-in; API keys and tokens never enter its form. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { SettingsMcpConnections } from "../SettingsMcpConnections.js";
import { McpConnectionClient, type McpConnectionClientPort, type McpOAuthFlow } from "../../client/mcp-connections.js";
import type { McpConfiguration } from "../../core/mcp-connection.js";
import { assertUICase } from "../../tests/scenario-case.js";

/** UI-157/FR-TOOL-004: all OAuth cases run once from the existing workspace-Settings scenario. */
export async function verifySettingsMcpOAuthContract(): Promise<void> {
  await assertUICase("UI-157: browser sign-in preserves scoped endpoints, saves only native references and ends polling", async () => {
    vi.useFakeTimers(); const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
    const account = { credentialRef: "00000000-0000-4000-8000-000000000001", vaultVersion: 1 };
    const flow: McpOAuthFlow = { flowId: "00000000-0000-4000-8000-000000000002", account, status: "waiting", authorizationUrl: "https://auth.example.test/authorize", redirectUrl: "http://127.0.0.1:43000/oauth/callback" };
    const configuration: McpConfiguration = { version: 0, connections: [] };
    const client: McpConnectionClientPort = { load: vi.fn(async () => configuration), save: vi.fn(async () => ({ ...configuration, version: 1 })), change: vi.fn(), test: vi.fn(), startOAuth: vi.fn(async () => flow), oauthStatus: vi.fn(async (): Promise<McpOAuthFlow> => ({ ...flow, status: "connected" })), cancelOAuth: vi.fn() };
    const browser = { openAuthorization: vi.fn(async () => {}) }, keychain = { beginSecureEntry: vi.fn(), rotateSecureEntry: vi.fn(), metadata: vi.fn(), delete: vi.fn() };
    const button = (name: string) => [...host.querySelectorAll("button")].find(button => button.textContent === name)!;
    try {
      await act(async () => root.render(<SettingsMcpConnections client={client} keychain={keychain} mcpBrowser={browser} />));
      await act(async () => button("Add MCP").click()); await act(async () => button("Supabase").click());
      const endpoint = host.querySelector<HTMLInputElement>('input[type="url"]')!, url = "https://mcp.supabase.com/mcp?project_ref=fixture&features=docs%2Cdatabase";
      await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(endpoint, url); endpoint.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(async () => button("Sign in").click()); expect(browser.openAuthorization).toHaveBeenCalledWith(flow.authorizationUrl);
      expect(host.textContent).toContain("Waiting for browser sign-in"); expect(button("Discover and save").disabled).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(host.textContent).not.toContain("Waiting for browser sign-in"); expect(button("Discover and save").disabled).toBe(false);
      const polls = vi.mocked(client.oauthStatus!).mock.calls.length; await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); expect(client.oauthStatus).toHaveBeenCalledTimes(polls);
      await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(client.save).toHaveBeenCalledWith({ expectedVersion: 0, enabled: true, url, authentication: { type: "oauth", account } }); expect(keychain.beginSecureEntry).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
  }, { before: [], after: [] });

  await assertUICase("UI-157: Render explains registration and rejects token-bearing sign-in projections", async () => {
    const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
    const client: McpConnectionClientPort = { load: vi.fn(async () => ({ version: 0, connections: [] })), save: vi.fn(), change: vi.fn(), test: vi.fn() };
    try {
      await act(async () => root.render(<SettingsMcpConnections client={client} />));
      await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Add MCP")!.click());
      await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Render")!.click());
      expect(host.textContent).toContain("Render requires a client ID registered for Orchestra");
      expect(host.querySelector<HTMLInputElement>('input[type="url"]')!.value).toBe("https://mcp.render.com/mcp");
      const payload = { flowId: "00000000-0000-4000-8000-000000000001", account: { credentialRef: "00000000-0000-4000-8000-000000000002", vaultVersion: 1 }, status: "connected", access_token: "must-not-cross" };
      const http = new McpConnectionClient({ serviceBaseUrl: "http://127.0.0.1:40000", sessionAuthorization: "fixture-local-human-session" } as import("../../shell/ports.js").ConnectionBootstrap, async () => Response.json(payload));
      await expect(http.startOAuth({ url: "https://mcp.render.com/mcp", expectedVersion: 0 })).rejects.toThrow("MCP_OAUTH_RECEIPT_INVALID");
    } finally { await act(async () => root.unmount()); host.remove(); }
  }, { before: [], after: [] });

  for (const initial of ["waiting", "preparing"] as const) {
    await assertUICase(`UI-157: ${initial} sign-in reports browser failure and reopens the same flow while polling continues`, async () => {
      vi.useFakeTimers();
      const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
      const account = { credentialRef: "00000000-0000-4000-8000-000000000011", vaultVersion: 1 };
      const waiting: McpOAuthFlow = { flowId: "00000000-0000-4000-8000-000000000012", account, status: "waiting", authorizationUrl: "https://auth.example.test/authorize" };
      let current: McpOAuthFlow = waiting;
      const client: McpConnectionClientPort = { load: vi.fn(async () => ({ version: 0, connections: [] })), save: vi.fn(), change: vi.fn(), test: vi.fn(),
        startOAuth: vi.fn(async (): Promise<McpOAuthFlow> => initial === "waiting" ? waiting : { flowId: waiting.flowId, account, status: "preparing" }),
        oauthStatus: vi.fn(async () => current), cancelOAuth: vi.fn() };
      const browser = { openAuthorization: vi.fn().mockRejectedValueOnce(new Error("native-detail-must-not-be-shown")).mockResolvedValue(undefined) };
      const button = (name: string) => [...host.querySelectorAll("button")].find(button => button.textContent === name)!;
      try {
        await act(async () => root.render(<SettingsMcpConnections client={client} mcpBrowser={browser} />));
        await act(async () => button("Add MCP").click()); await act(async () => button("Supabase").click());
        await act(async () => button("Sign in").click());
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("The browser could not be opened");
        expect(host.textContent).not.toContain("native-detail-must-not-be-shown");
        expect(browser.openAuthorization).toHaveBeenCalledExactlyOnceWith(waiting.authorizationUrl);
        expect(host.querySelector('a[target="_blank"]')).toBeNull();
        await act(async () => button("Open sign-in again").click());
        expect(browser.openAuthorization.mock.calls).toEqual([[waiting.authorizationUrl], [waiting.authorizationUrl]]);
        expect(host.querySelector('[role="alert"]')).toBeNull();
        current = { flowId: waiting.flowId, account, status: "connected" };
        await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
        expect(button("Discover and save").disabled).toBe(false);
        expect(host.textContent).not.toContain("Waiting for browser sign-in");
        expect(client.startOAuth).toHaveBeenCalledOnce();
        expect(client.cancelOAuth).not.toHaveBeenCalled();
      } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
    }, { before: [], after: [] });
  }
}
