/** ADR-368: pair a phone with this computer's project chat. The service authors every state and time; this sheet renders them and asks for changes. */
import { useEffect, useMemo, useRef, useState } from "react";
import { encode } from "uqr";
import type { RemoteChatAccessView } from "@orchestra/schemas/wire/remote-chat-access";
import type { RemoteChatAccessClientPort } from "../core/remote-chat-access-port.js";
import { RemoteChatAccessClient } from "../client/remote-chat-access.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { SelectionSheet } from "./SelectionSheet.js";
import "./phone-access.css";

/** While the sheet is open it reads the service again, so a scanned code and a paired phone show up without a click. */
const REFRESH_MS = 3_000;

const STOPPED: Readonly<Record<string, string>> = {
  keyRefused: "The server refused the key. Check that the key in Settings is the server's enrollment key.",
  keyUnavailable: "Orchestra couldn't read the key from Windows Credential Manager. Enter it again in Settings.",
  serverUnreachable: "The server didn't answer. Check its address in Settings and that it is running.",
  serverRestarted: "The server restarted or ended this computer's access. Turn phone access on again and pair your phone again.",
  projectUnavailable: "This project couldn't be shared just now. Try again once it has opened.",
};

const REFUSED: Readonly<Record<string, string>> = {
  REMOTE_CHAT_ACCESS_NOT_SET_UP: "Set the server address and key in Settings first.",
  REMOTE_CHAT_KEY_STORAGE_UNAVAILABLE: "Phone access needs the Orchestra desktop app on Windows to read the key.",
  REMOTE_CHAT_GATEWAY_UNAVAILABLE: "The server didn't answer. Try again.",
  REMOTE_CHAT_ACCESS_OFF: "Phone access is off.",
};

/** A time the service or the gateway authored, shown in the person's own clock format. */
function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The pairing link as a QR code: SVG geometry only, dark on white in every theme so phone cameras read it. */
export function PhoneQrCode({ value }: { readonly value: string }) {
  const code = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 4 });
    let path = "";
    qr.data.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += `M${x} ${y}h1v1h-1z`; }));
    return { path, size: qr.size };
  }, [value]);
  return (
    <svg className="phone-access__qr" role="img" aria-label="Pairing code for your phone" viewBox={`0 0 ${code.size} ${code.size}`} shapeRendering="crispEdges">
      <rect className="phone-access__qr-light" width={code.size} height={code.size} />
      <path className="phone-access__qr-dark" d={code.path} />
    </svg>
  );
}

/** The phone sheet for the project in view. */
export default function PhoneAccessSheet({ bootstrap, client: suppliedClient, projectId, projectName, onClose, onOpenSettings }: {
  /** The loopback service; the client is built here so it loads with the sheet. */
  readonly bootstrap?: ConnectionBootstrap;
  readonly client?: RemoteChatAccessClientPort;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly onClose: () => void;
  readonly onOpenSettings: () => void;
}) {
  const client = useMemo(() => suppliedClient ?? new RemoteChatAccessClient(bootstrap!), [suppliedClient, bootstrap]);
  const [view, setView] = useState<RemoteChatAccessView>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  // Counts changes begun and finished; a read that overlapped one may predate it, so its answer is dropped.
  const changes = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    // One read at a time: the service asks the server for the phone list, which can take a while.
    const read = (): void => {
      if (reading) return;
      reading = true;
      const seen = changes.current;
      void client.load(controller.signal).then((next) => { if (changes.current === seen) setView(next); setLoadFailed(false); },
        () => { if (!controller.signal.aborted) setLoadFailed(true); }).finally(() => { reading = false; });
    };
    read();
    const timer = window.setInterval(read, REFRESH_MS);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [client]);

  /** Ask the service for one change and show the view it answers with. */
  const act = async (change: () => Promise<RemoteChatAccessView>): Promise<void> => {
    setBusy(true); setError(undefined); setCopied(false);
    changes.current += 1;
    try {
      setView(await change());
    } catch (failure) {
      setError(REFUSED[failure instanceof Error ? failure.message : ""] ?? "That didn't work. Try again.");
    } finally {
      changes.current += 1;
      setBusy(false);
    }
  };

  const copy = (link: string): void => {
    void navigator.clipboard?.writeText(link).then(() => setCopied(true), () => setError("The link couldn't be copied. Select it and copy it instead."));
  };

  const access = view?.access;
  const ready = view !== undefined && view.gatewayOrigin !== undefined && view.key !== undefined;
  // Phone access for the project in view; access for another project offers to switch.
  const mine = projectId !== undefined && access !== undefined && access.state !== "off" && access.projectId === projectId ? access : undefined;
  return (
    <SelectionSheet title="Use on phone" className="phone-access-sheet" onClose={onClose}
      description="Chat with this project's Agent from your phone. Tasks, files and keys stay on this computer, which must stay on and online.">
      <div className="phone-access" aria-busy={busy}>
        {error !== undefined && <p className="phone-access__error" role="alert">{error}</p>}
        {view === undefined && (loadFailed
          ? <p role="alert">Phone access couldn&apos;t be read. Check that Orchestra is running.</p>
          : <p role="status">Loading phone access…</p>)}
        {view !== undefined && !ready && (
          <div className="phone-access__setup">
            <p>First deploy your Orchestra server, then enter its address and key in Settings. The steps are in docs/REMOTE_CHAT.md.</p>
            <button type="button" className="phone-access__primary" data-sheet-autofocus onClick={onOpenSettings}>Open phone access settings</button>
          </div>
        )}
        {ready && projectId === undefined && <p>Open a project to use its chat on your phone.</p>}
        {ready && projectId !== undefined && access !== undefined && mine === undefined && access.state !== "starting" && (
          <div className="phone-access__setup">
            <p>{access.state === "on" ? "Phone access is on for another project." : <>Your phone will reach <strong>{projectName ?? "this project"}</strong> through <span className="phone-access__origin">{view.gatewayOrigin}</span>.</>}</p>
            <button type="button" className="phone-access__primary" data-sheet-autofocus disabled={busy} onClick={() => void act(() => client.turnOn(projectId))}>
              {access.state === "on" ? "Use this project instead" : "Turn on phone access"}
            </button>
            {access.state === "on" && <button type="button" disabled={busy} onClick={() => void act(() => client.turnOff())}>Turn off</button>}
          </div>
        )}
        {ready && access?.state === "starting" && <p role="status" className="phone-access__status">Connecting to the server…</p>}
        {ready && mine?.state === "stopped" && (
          <div className="phone-access__setup">
            <p role="alert">{STOPPED[mine.reason]}</p>
            <button type="button" className="phone-access__primary" data-sheet-autofocus disabled={busy} onClick={() => void act(() => client.turnOn(mine.projectId))}>Turn on again</button>
            {(mine.reason === "keyRefused" || mine.reason === "keyUnavailable" || mine.reason === "serverUnreachable") &&
              <button type="button" onClick={onOpenSettings}>Open phone access settings</button>}
          </div>
        )}
        {ready && mine?.state === "on" && <>
          <p role="status" className="phone-access__status" data-connected={mine.connected}>
            {mine.connected ? <>Connected to <span className="phone-access__origin">{view.gatewayOrigin}</span></> : "Reconnecting to the server…"}
          </p>
          {mine.pairing !== undefined ? (
            <div className="phone-access__pair">
              <PhoneQrCode value={mine.pairing.pairingUrl} />
              <div className="phone-access__pair-text">
                <h3>Scan with your phone&apos;s camera</h3>
                <p>Or open this link on your phone. It works once, until {clock(mine.pairing.expiresAt)}. Anyone with it can use this chat, so share it only with your own phone.</p>
                <code className="phone-access__link">{mine.pairing.pairingUrl}</code>
                <div className="phone-access__actions">
                  <button type="button" data-sheet-autofocus onClick={() => copy(mine.pairing!.pairingUrl)}>{copied ? "Copied" : "Copy link"}</button>
                  <button type="button" disabled={busy} onClick={() => void act(() => client.newCode())}>New code</button>
                </div>
              </div>
            </div>
          ) : (
            <div className="phone-access__setup">
              <p>{(mine.phones ?? []).length > 0 ? "Your phone is paired. To pair another, make a new code." : "The code was used or expired."}</p>
              <button type="button" className="phone-access__primary" data-sheet-autofocus disabled={busy} onClick={() => void act(() => client.newCode())}>New code</button>
            </div>
          )}
          <section className="phone-access__phones" aria-label="Paired phones">
            <h3>Paired phones</h3>
            {mine.phones === undefined ? <p>The server couldn&apos;t list them just now.</p>
              : mine.phones.length === 0 ? <p>No phone is paired yet.</p>
                : <ul>{mine.phones.map((phone) => (
                  <li key={phone.sessionId}>
                    <span>{phone.pairedAt === undefined ? "Phone" : `Phone paired at ${clock(phone.pairedAt)}`} · access until {clock(phone.expiresAt)}</span>
                    <button type="button" disabled={busy} onClick={() => void act(() => client.disconnect(phone.sessionId))}>Disconnect</button>
                  </li>
                ))}</ul>}
          </section>
          {mine.settingsChanged && <p className="phone-access__note">The settings changed. They apply the next time you turn phone access on.</p>}
          <div className="phone-access__footer">
            <p>A phone stays paired for an hour, or until its page is reloaded.</p>
            <button type="button" disabled={busy} onClick={() => void act(() => client.turnOff())}>Turn off phone access</button>
          </div>
        </>}
      </div>
    </SelectionSheet>
  );
}
