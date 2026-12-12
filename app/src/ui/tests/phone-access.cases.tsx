/** ADR-368: phone access in the desktop — Settings keeps the server address and a key reference, the sheet pairs a phone, and the client speaks the shared contract. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { encode } from "uqr";
import type { RemoteChatAccessView } from "@orchestra/schemas/wire/remote-chat-access";
import { SettingsPhoneAccess } from "../SettingsPhoneAccess.js";
import PhoneAccessSheet from "../PhoneAccessSheet.js";
import WorkspaceToolbar from "../WorkspaceToolbar.js";
import { RemoteChatAccessClient } from "../../client/remote-chat-access.js";
import type { RemoteChatAccessClientPort } from "../../core/remote-chat-access-port.js";
import type { KeychainPort } from "../../shell/ports.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const mount = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};
const unmount = async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const KEY = { credentialRef: "6f1c2a8e-0b7d-4c3e-9a21-5d4f3b2c1a09", vaultVersion: 1 };
const NEW_KEY = { credentialRef: "7a2d3b9f-1c8e-4d4f-8b32-6e5a4c3d2b10", vaultVersion: 1 };
const LINK = `https://chat.example.com/chat.html#pairingToken=${"p".repeat(43)}`;
const off = (extra: Partial<RemoteChatAccessView> = {}): RemoteChatAccessView => ({ version: 1, gatewayOrigin: "https://chat.example.com", key: KEY,
  keyStorage: "available", access: { state: "off" }, ...extra });
const on = (access: Partial<Extract<RemoteChatAccessView["access"], { state: "on" }>> = {}): RemoteChatAccessView => off({
  access: { state: "on", projectId: "project-1", connected: true, settingsChanged: false,
    pairing: { pairingUrl: LINK, expiresAt: "2026-10-06T12:02:00.000Z" }, phones: [], ...access } });

/** A scripted client: each call answers with the next view, and every call is recorded. */
function client(views: Partial<Record<keyof RemoteChatAccessClientPort, RemoteChatAccessView | Error>>, load: RemoteChatAccessView) {
  const answer = (name: keyof RemoteChatAccessClientPort) => vi.fn(async () => {
    const next = views[name];
    if (next instanceof Error) throw next;
    return next ?? load;
  });
  return { load: vi.fn(async () => load), saveSettings: answer("saveSettings"), turnOn: answer("turnOn"), newCode: answer("newCode"),
    disconnect: answer("disconnect"), turnOff: answer("turnOff") } satisfies RemoteChatAccessClientPort;
}

const button = (text: string) => {
  const found = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  expect(found, text).toBeDefined();
  return found!;
};
const click = async (text: string) => { await act(async () => { button(text).dispatchEvent(new MouseEvent("click", { bubbles: true })); }); await settle(); };
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
};
const sheet = async (props: Partial<Parameters<typeof PhoneAccessSheet>[0]> & { readonly client: RemoteChatAccessClientPort }) => {
  // jsdom has no modal dialogs; the sheet's own content is what this checks.
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute("open"); };
  await act(async () => { root.render(<PhoneAccessSheet projectId="project-1" projectName="Orchestra" onClose={() => undefined} onOpenSettings={() => undefined} {...props} />); });
  await settle();
};

/** Exercise phone access inside the factory-workspace-settings scenario. */
export async function verifyPhoneAccessContract(): Promise<void> {
  await assertUICase("UI-157: a failed Settings read can be retried without saving or starting phone access", async () => {
    const phone = client({}, off());
    phone.load.mockRejectedValueOnce(new Error("offline"));
    await act(async () => root.render(<SettingsPhoneAccess client={phone} />));
    expect(container.querySelector("[role=alert]")?.textContent).toContain("could not be loaded");
    await click("Try again");
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe("https://chat.example.com");
    expect(phone.load).toHaveBeenCalledTimes(2);
    expect(phone.saveSettings).not.toHaveBeenCalled();
    expect(phone.turnOn).not.toHaveBeenCalled();
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368/NFR-SEC-001: Settings saves the server address and keeps only the key's vault reference, replacing then deleting the old key", async () => {
    const empty: RemoteChatAccessView = { version: 0, keyStorage: "available", access: { state: "off" } };
    const withAddress = { ...empty, version: 1, gatewayOrigin: "https://chat.example.com" };
    const withKey = { ...withAddress, version: 2, key: KEY };
    const replaced = { ...withAddress, version: 3, key: NEW_KEY };
    const saves = [withAddress, withKey, replaced, { ...withAddress, version: 4 }];
    const phone = { ...client({}, empty), saveSettings: vi.fn(async () => saves.shift()!) };
    const created = [KEY, NEW_KEY];
    const keychain = { beginSecureEntry: vi.fn(async () => created.shift()!), rotateSecureEntry: vi.fn(), delete: vi.fn(async () => undefined),
      metadata: vi.fn() } satisfies KeychainPort;
    await act(async () => { root.render(<SettingsPhoneAccess client={phone} keychain={keychain} />); });
    await settle();
    expect(container.textContent).toContain("Not set. Enter the enrollment key you gave the server.");
    await type(container.querySelector<HTMLInputElement>("input[type=url]")!, " https://chat.example.com ");
    await click("Save address");
    expect(phone.saveSettings).toHaveBeenLastCalledWith(0, "https://chat.example.com", null);
    await click("Enter key…");
    expect(keychain.beginSecureEntry).toHaveBeenCalledWith(expect.objectContaining({ provider: "Orchestra server", connectionLabel: "Phone access" }));
    expect(phone.saveSettings).toHaveBeenLastCalledWith(1, "https://chat.example.com", KEY);
    expect(container.textContent).toContain("Key saved in Windows Credential Manager.");
    expect(container.textContent).toContain("Orchestra never shows it again.");
    await click("Replace key…");
    expect(phone.saveSettings).toHaveBeenLastCalledWith(2, "https://chat.example.com", NEW_KEY);
    expect(keychain.delete).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: KEY.credentialRef, expectedVaultVersion: 1 }));
    await click("Remove key");
    expect(phone.saveSettings).toHaveBeenLastCalledWith(3, "https://chat.example.com", null);
    expect(keychain.delete).toHaveBeenLastCalledWith(expect.objectContaining({ credentialRef: NEW_KEY.credentialRef }));
    for (const call of phone.saveSettings.mock.calls as unknown[][]) expect(JSON.stringify(call)).not.toMatch(/secret|password/iu);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368: a refused address explains itself, a key the settings never took is deleted again, and no keychain disables keys", async () => {
    const refused = Object.assign(new Error("REMOTE_CHAT_GATEWAY_ADDRESS_INVALID"));
    const phone = { ...client({}, off({ key: undefined })), saveSettings: vi.fn(async () => { throw refused; }) };
    const keychain = { beginSecureEntry: vi.fn(async () => NEW_KEY), rotateSecureEntry: vi.fn(), delete: vi.fn(async () => undefined), metadata: vi.fn() };
    await act(async () => { root.render(<SettingsPhoneAccess client={phone} keychain={keychain} />); });
    await settle();
    await type(container.querySelector<HTMLInputElement>("input[type=url]")!, "http://chat.example.com");
    await click("Save address");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Use HTTPS");
    await click("Enter key…");
    expect(keychain.delete, "the stored key is removed when the settings refuse it").toHaveBeenCalledWith(expect.objectContaining({ credentialRef: NEW_KEY.credentialRef }));
    await act(async () => { root.render(<SettingsPhoneAccess client={client({}, off({ key: undefined }))} />); });
    await settle();
    expect(container.textContent).toContain("Keeping the key needs the Orchestra desktop app on Windows.");
    expect(button("Enter key…").disabled).toBe(true);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368/UI-174: the sheet turns phone access on and shows the code as a QR code with its link and expiry", async () => {
    const phone = client({ turnOn: on() }, off());
    await sheet({ client: phone });
    expect(container.textContent).toContain("through https://chat.example.com");
    await click("Turn on phone access");
    expect(phone.turnOn).toHaveBeenCalledWith("project-1");
    const qr = container.querySelector<SVGSVGElement>("svg.phone-access__qr")!;
    expect(qr.getAttribute("aria-label")).toBe("Pairing code for your phone");
    const expected = encode(LINK, { ecc: "M", border: 4 });
    expect(qr.getAttribute("viewBox")).toBe(`0 0 ${expected.size} ${expected.size}`);
    expect(qr.querySelector("path.phone-access__qr-dark")!.getAttribute("d")!.match(/M/gu)!.length,
      "one square per dark module").toBe(expected.data.flat().filter(Boolean).length);
    expect(container.querySelector(".phone-access__link")?.textContent).toBe(LINK);
    expect(container.textContent).toContain(`It works once, until ${new Date("2026-10-06T12:02:00.000Z").toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`);
    expect(container.textContent).toContain("Connected to https://chat.example.com");
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await click("Copy link");
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(button("Copied")).toBeDefined();
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368: once a phone pairs, the sheet lists it to disconnect, makes new codes and turns phone access off", async () => {
    const paired = on({ pairing: undefined, phones: [{ sessionId: "session-1", pairedAt: "2026-10-06T12:00:30.000Z", expiresAt: "2026-10-06T13:00:30.000Z" }] });
    const phone = client({ newCode: on(), disconnect: on({ pairing: undefined }), turnOff: off() }, paired);
    await sheet({ client: phone });
    expect(container.querySelector("svg.phone-access__qr"), "a used code is not shown").toBeNull();
    expect(container.textContent).toContain("Your phone is paired. To pair another, make a new code.");
    expect(container.querySelector(".phone-access__phones li")?.textContent).toContain("Phone paired at");
    await click("Disconnect");
    expect(phone.disconnect).toHaveBeenCalledWith("session-1");
    expect(container.textContent).toContain("No phone is paired yet.");
    await click("New code");
    expect(phone.newCode).toHaveBeenCalledTimes(1);
    expect(container.querySelector("svg.phone-access__qr")).not.toBeNull();
    await click("Turn off phone access");
    expect(phone.turnOff).toHaveBeenCalledTimes(1);
    expect(button("Turn on phone access")).toBeDefined();
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368/UI-158: the sheet says why phone access stopped, offers Settings when it helps, and switches projects", async () => {
    for (const [reason, text, settings] of [["keyRefused", "The server refused the key.", true], ["serverRestarted", "The server restarted", false],
      ["serverUnreachable", "The server didn't answer.", true], ["projectUnavailable", "couldn't be shared just now", false]] as const) {
      const openSettings = vi.fn();
      const phone = client({ turnOn: on() }, off({ access: { state: "stopped", projectId: "project-1", reason } }));
      await sheet({ client: phone, onOpenSettings: openSettings });
      expect(container.querySelector("[role=alert]")?.textContent, reason).toContain(text);
      expect([...container.querySelectorAll("button")].some((candidate) => candidate.textContent === "Open phone access settings"), reason).toBe(settings);
      await click("Turn on again");
      expect(phone.turnOn).toHaveBeenCalledWith("project-1");
    }
    const elsewhere = client({ turnOn: on() }, on({ projectId: "project-2" }));
    await sheet({ client: elsewhere });
    expect(container.textContent).toContain("Phone access is on for another project.");
    await click("Use this project instead");
    expect(elsewhere.turnOn).toHaveBeenCalledWith("project-1");
    const unset = vi.fn();
    await sheet({ client: client({}, { version: 0, keyStorage: "available", access: { state: "off" } }), onOpenSettings: unset });
    await click("Open phone access settings");
    expect(unset).toHaveBeenCalledTimes(1);
    const refused = client({ turnOn: new Error("REMOTE_CHAT_GATEWAY_UNAVAILABLE") }, off());
    await sheet({ client: refused });
    await click("Turn on phone access");
    expect(container.querySelector("[role=alert]")?.textContent).toBe("The server didn't answer. Try again.");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368: the open sheet reads the service again, so a scanned code drops without a click", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const phone = client({}, on());
    await sheet({ client: phone });
    expect(phone.load).toHaveBeenCalledTimes(1);
    phone.load.mockResolvedValue(on({ pairing: undefined, phones: [{ sessionId: "session-1", expiresAt: "2026-10-06T13:00:00.000Z" }] }));
    await act(async () => { vi.advanceTimersByTime(3_000); });
    await settle();
    expect(phone.load).toHaveBeenCalledTimes(2);
    expect(container.querySelector("svg.phone-access__qr")).toBeNull();
    expect(container.querySelector(".phone-access__phones li")?.textContent).toContain("Phone · access until");
    // One read at a time, and a read that overlapped a change cannot undo it.
    let answerRead!: (view: RemoteChatAccessView) => void;
    phone.load.mockImplementationOnce(() => new Promise<RemoteChatAccessView>((resolve) => { answerRead = resolve; }));
    await act(async () => { vi.advanceTimersByTime(3_000); });
    await act(async () => { vi.advanceTimersByTime(6_000); });
    expect(phone.load, "a slow read is not repeated").toHaveBeenCalledTimes(3);
    await click("New code");
    expect(container.querySelector("svg.phone-access__qr")).not.toBeNull();
    await act(async () => { answerRead(on({ pairing: undefined, phones: [] })); });
    await settle();
    expect(container.querySelector("svg.phone-access__qr"), "the overlapping read is dropped").not.toBeNull();
    await act(async () => root.render(<></>));
    await act(async () => { vi.advanceTimersByTime(9_000); });
    expect(phone.load, "a closed sheet stops reading").toHaveBeenCalledTimes(3);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368: the workspace toolbar opens Use on phone", async () => {
    const onPhone = vi.fn();
    const noop = () => undefined;
    await act(async () => { root.render(<WorkspaceToolbar projectName="Orchestra" panelOpen={false} workOpen={false}
      available onTeam={noop} onBrowser={noop} onWork={noop} onTogglePanel={noop} onPhone={onPhone} />); });
    const phone = container.querySelector<HTMLButtonElement>('button[aria-label="Use on phone"]')!;
    // ADR-409: an icon, with its description on hover and focus.
    expect([phone.textContent, phone.dataset.tip]).toEqual(["", "Use on phone: pair a phone with this chat"]);
    await act(async () => { phone.click(); });
    expect(onPhone).toHaveBeenCalledTimes(1);
    await act(async () => { root.render(<WorkspaceToolbar projectName="Orchestra" panelOpen={false} workOpen={false}
      available onTeam={noop} onBrowser={noop} onWork={noop} onTogglePanel={noop} />); });
    expect(container.querySelector('button[aria-label="Use on phone"]'), "no service, no button").toBeNull();
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-368/NFR-SEC-001: the client keys every change, sends no body where none belongs, and keeps only the service's reason code", async () => {
    const calls: { method: string; url: string; headers: Record<string, string>; body?: string }[] = [];
    let failure: { status: number; body: unknown } | undefined;
    const fetchImplementation = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      calls.push({ method: String(init?.method), url: String(url), headers: { ...(init?.headers as Record<string, string>) },
        ...(init?.body === undefined ? {} : { body: String(init.body) }) });
      if (failure !== undefined) return new Response(JSON.stringify(failure.body), { status: failure.status, headers: { "content-type": "application/problem+json" } });
      return new Response(JSON.stringify(off()), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const phone = new RemoteChatAccessClient({ serviceBaseUrl: "http://127.0.0.1:3010/", sessionAuthorization: "session-token", contractVersion: "1.0.0",
      serviceVersion: "1.0.0", instanceId: "instance-1" }, fetchImplementation);
    expect(await phone.load()).toEqual(off());
    await phone.saveSettings(1, "https://chat.example.com", KEY);
    await phone.turnOn("project-1");
    await phone.newCode();
    await phone.disconnect("session/1");
    await phone.turnOff();
    expect(calls.map(({ method, url }) => `${method} ${new URL(url).pathname}`)).toEqual(["GET /remote-chat/access", "PUT /remote-chat/access/settings",
      "POST /remote-chat/access", "POST /remote-chat/access/pairings", "DELETE /remote-chat/access/phones/session%2F1", "DELETE /remote-chat/access"]);
    expect(calls[0]!.headers["Idempotency-Key"]).toBeUndefined();
    for (const call of calls.slice(1)) expect(call.headers["X-Orchestra-Session"]).toBe("session-token");
    for (const call of calls.slice(1, 3)) expect(JSON.parse(call.body!).idempotencyKey).toBe(call.headers["Idempotency-Key"]);
    for (const call of calls.slice(3)) expect([call.body, call.headers["Content-Type"], typeof call.headers["Idempotency-Key"]]).toEqual([undefined, undefined, "string"]);
    failure = { status: 409, body: { code: "REMOTE_CHAT_ACCESS_NOT_SET_UP", detail: "free text that is never kept" } };
    await expect(phone.turnOn("project-1")).rejects.toThrow("REMOTE_CHAT_ACCESS_NOT_SET_UP");
    failure = { status: 500, body: { code: "<script>" } };
    await expect(phone.turnOff()).rejects.toThrow("REMOTE_CHAT_ACCESS_REFUSED");
    failure = { status: 200, body: { version: 1, keyStorage: "available", access: { state: "on" } } };
    await expect(phone.load(), "a malformed view is refused, not rendered").rejects.toThrow("REMOTE_CHAT_ACCESS_INVALID");
  }, { before: [mount], after: [unmount] });
}
