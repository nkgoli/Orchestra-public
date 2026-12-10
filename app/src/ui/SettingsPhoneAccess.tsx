/** ADR-368: the gateway address and its key for phone access. The key is entered in the native Windows prompt; this page sees only its vault reference. */
import { useEffect, useId, useState } from "react";
import type { RemoteChatAccessView } from "@orchestra/schemas/wire/remote-chat-access";
import type { RemoteChatAccessClientPort } from "../core/remote-chat-access-port.js";
import type { KeychainPort } from "../shell/ports.js";
import "./phone-access.css";

/** The labels the native prompt shows, so the person knows which key it asks for. */
const PROMPT = { provider: "Orchestra server", connectionLabel: "Phone access" } as const;

/** Plain words for the service's refusals; anything else reads as a general failure. */
const REFUSALS: Readonly<Record<string, string>> = {
  REMOTE_CHAT_GATEWAY_ADDRESS_INVALID: "Enter the server's address, such as https://chat.example.com. Use HTTPS; plain HTTP works only for http://127.0.0.1 on this computer.",
  REMOTE_CHAT_ACCESS_SETTINGS_CHANGED: "Phone access settings changed elsewhere. The current settings are shown; try again.",
  CREDENTIAL_ENTRY_CANCELLED: "The key was not saved.",
};

/** Edit the gateway address and key against the service's versioned record. */
export function SettingsPhoneAccess({ client, keychain }: {
  readonly client: RemoteChatAccessClientPort;
  readonly keychain?: KeychainPort;
}) {
  const [view, setView] = useState<RemoteChatAccessView>();
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const id = useId();

  /** Mirror the saved settings into the form. */
  const accept = (next: RemoteChatAccessView): void => {
    setView(next);
    setAddress(next.gatewayOrigin ?? "");
  };

  useEffect(() => {
    const controller = new AbortController();
    client.load(controller.signal).then(accept).catch(() => { if (!controller.signal.aborted) setError("Phone access settings could not be loaded."); });
    return () => controller.abort();
  }, [client]);

  /** Run one change; a refusal reloads the current record so the form shows what is saved. */
  const run = async (change: (current: RemoteChatAccessView) => Promise<string>): Promise<void> => {
    if (view === undefined) return;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      setStatus(await change(view));
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(REFUSALS[code] ?? "Phone access settings could not be saved.");
      await client.load().then(accept).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const saveAddress = () => run(async (current) => {
    accept(await client.saveSettings(current.version, address.trim() === "" ? null : address.trim(), current.key ?? null));
    return address.trim() === "" ? "Server address removed." : "Server address saved.";
  });

  /** A new key is stored first; the settings then point at it, and only then is the old key deleted. */
  const enterKey = () => run(async (current) => {
    if (keychain === undefined) throw new Error("KEYCHAIN_UNAVAILABLE");
    const created = await keychain.beginSecureEntry({ ...PROMPT, confirmationId: crypto.randomUUID() });
    let next: RemoteChatAccessView;
    try {
      next = await client.saveSettings(current.version, current.gatewayOrigin ?? null, created);
    } catch (failure) {
      await keychain.delete({ credentialRef: created.credentialRef, expectedVaultVersion: created.vaultVersion,
        connectionLabel: PROMPT.connectionLabel, confirmationId: crypto.randomUUID() }).catch(() => undefined);
      throw failure;
    }
    accept(next);
    if (current.key !== undefined) {
      await keychain.delete({ credentialRef: current.key.credentialRef, expectedVaultVersion: current.key.vaultVersion,
        connectionLabel: PROMPT.connectionLabel, confirmationId: crypto.randomUUID() }).catch(() => undefined);
    }
    return current.key === undefined ? "Key saved in Windows Credential Manager." : "Key replaced.";
  });

  const removeKey = () => run(async (current) => {
    if (current.key === undefined) return "No key is saved.";
    accept(await client.saveSettings(current.version, current.gatewayOrigin ?? null, null));
    await keychain?.delete({ credentialRef: current.key.credentialRef, expectedVaultVersion: current.key.vaultVersion,
      connectionLabel: PROMPT.connectionLabel, confirmationId: crypto.randomUUID() }).catch(() => undefined);
    return "Key removed.";
  });

  const canStoreKeys = keychain !== undefined && view?.keyStorage === "available";
  return (
    <section className="factory-settings__providers settings-phone-access" aria-label="Phone access">
      <header className="factory-settings__provider-header"><div>
        <p>Use this computer&apos;s project chat from your phone, through an Orchestra server you deploy. Tasks, files and provider keys stay on this computer. Turn phone access on with the Phone button in the project&apos;s toolbar.</p>
      </div></header>
      {error && <p role="alert">{error}</p>}{status && <p role="status">{status}</p>}
      {!view && !error && <p role="status">Loading phone access…</p>}
      {view && (
        <form className="factory-settings__provider-form settings-card" onSubmit={(event) => { event.preventDefault(); void saveAddress(); }}>
          <div className="settings-row">
            <div className="settings-row__text">
              <label className="settings-row__label" htmlFor={`${id}-address`}>Server address</label>
              <p className="settings-row__help" id={`${id}-address-help`}>The HTTPS address of your Orchestra server, such as https://chat.example.org. Setup steps are in docs/REMOTE_CHAT.md.</p>
            </div>
            <input id={`${id}-address`} className="settings-text" type="url" inputMode="url" autoComplete="off" spellCheck={false}
              placeholder="https://" value={address} disabled={busy} aria-describedby={`${id}-address-help`}
              onChange={(event) => setAddress(event.target.value)} />
          </div>
          <div className="settings-card__actions">
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || address.trim() === (view.gatewayOrigin ?? "")}>Save address</button>
          </div>
          <div className="settings-row">
            <div className="settings-row__text">
              <span className="settings-row__label">Server key</span>
              <p className="settings-row__help" role="status">
                {view.key !== undefined ? "Saved in Windows Credential Manager. Orchestra never shows it again."
                  : canStoreKeys ? "Not set. Enter the enrollment key you gave the server."
                    : "Keeping the key needs the Orchestra desktop app on Windows."}
              </p>
            </div>
            <div className="settings-phone-access__key-actions">
              <button type="button" disabled={busy || !canStoreKeys} onClick={() => void enterKey()}>
                {view.key === undefined ? "Enter key…" : "Replace key…"}
              </button>
              {view.key !== undefined && <button type="button" disabled={busy} onClick={() => void removeKey()}>Remove key</button>}
            </div>
          </div>
        </form>
      )}
    </section>
  );
}
