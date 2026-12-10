/** Present remote-worker discovery, explicit code pairing and service-reported runtime qualification. */

import { memo, useEffect, useRef, useState } from "react";
import type {
  NearbyRemoteWorker,
  RemoteSharingProfile,
  RemoteWorker,
  RemoteWorkerClientPort,
} from "../client/remote-workers.js";

export interface SettingsRemoteWorkersProps {
  readonly client: RemoteWorkerClientPort;
  readonly onWorkersChanged?: () => void;
}

/** Load connected workers, nearby hints and sharing profiles, then expose human-triggered pairing and revocation. */
function SettingsRemoteWorkersView({
  client,
  onWorkersChanged,
}: SettingsRemoteWorkersProps) {
  const [workers, setWorkers] = useState<readonly RemoteWorker[]>([]);
  const [sharingProfiles, setSharingProfiles] = useState<readonly RemoteSharingProfile[]>([]);
  const [pairingCode, setPairingCode] = useState("");
  const [advertiseHost, setAdvertiseHost] = useState("");
  const [incomingCode, setIncomingCode] = useState("");
  const [status, setStatus] = useState("Loading connected computers…");
  const [busy, setBusy] = useState(false);
  const [nearby, setNearby] = useState<readonly NearbyRemoteWorker[]>([]);
  const [localDiscoveryId, setLocalDiscoveryId] = useState("");
  const [selectedNearbyId, setSelectedNearbyId] = useState("");
  const [scanning, setScanning] = useState(true);
  // A failed load says so at the top and turns off the actions that need it.
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [listed, setListed] = useState(false);
  // Only what this session's own clicks showed; the service does not report sharing state here.
  const [sharing, setSharing] = useState<"unknown" | "on" | "off">("unknown");
  const incomingCodeRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const abort = new AbortController();
    void client.list(abort.signal).then((next) => {
      setWorkers(next);
      setListed(true);
      setLoadFailed(false);
      setStatus("");
    }).catch(() => {
      if (abort.signal.aborted) return;
      setLoadFailed(true);
      setStatus("");
    });
    void client.sharingProfiles(abort.signal).then(setSharingProfiles).catch(() => undefined);
    void client.scanNearby(abort.signal).then((scan) => {
      setNearby(scan.nearby);
      setLocalDiscoveryId(scan.localDiscoveryId);
    }).catch(() => undefined).finally(() => setScanning(false));

    return () => abort.abort();
  }, [client, loadAttempt]);

  /** Refresh enrolled workers and local sharing profiles together after a connection change. */
  const refresh = async (): Promise<void> => {
    const [nextWorkers, nextSharingProfiles] = await Promise.all([
      client.list(),
      client.sharingProfiles(),
    ]);
    setWorkers(nextWorkers);
    setSharingProfiles(nextSharingProfiles);
  };

  /** Request a pairing code, refresh qualification results and attempt to copy the code to the clipboard. */
  const makeAvailable = async (): Promise<void> => {
    setBusy(true);
    setStatus("Testing installed agents for remote sharing…");
    try {
      const reachableAddress = advertiseHost.trim();
      const code = await client.pairingCode(
        reachableAddress === "" ? undefined : reachableAddress,
      );
      setPairingCode(code);
      setSharing("on");
      setSharingProfiles(await client.sharingProfiles());
      await navigator.clipboard?.writeText(code).catch(() => undefined);
      setStatus("Pairing code copied. Paste it into Orchestra on the other computer.");
    } catch {
      await client.sharingProfiles().then(setSharingProfiles).catch(() => undefined);
      setStatus("No agent passed remote-sharing qualification. Review the agent results and try again.");
    } finally {
      setBusy(false);
    }
  };

  /** Refresh nearby discovery hints without enrolling or trusting a discovered computer. */
  const scanNearby = async (): Promise<void> => {
    setScanning(true);
    try {
      const scan = await client.scanNearby();
      setNearby(scan.nearby);
      setLocalDiscoveryId(scan.localDiscoveryId);
      setStatus(scan.nearby.length === 0
        ? "No nearby Orchestra computers responded. You can still connect one with its pairing code."
        : `${scan.nearby.length} nearby Orchestra computer${scan.nearby.length === 1 ? "" : "s"} found.`);
    } catch {
      setStatus("Nearby discovery is unavailable on this network. Manual pairing still works.");
    } finally {
      setScanning(false);
    }
  };

  /** Enroll from the pasted pairing code and refresh worker availability before notifying the parent. */
  const connect = async (): Promise<void> => {
    const code = incomingCode.trim();
    if (code.length < 16) {
      setStatus("Paste the pairing code from the other computer first.");
      return;
    }
    setBusy(true);
    setStatus("Connecting the remote computer…");
    try {
      await client.enroll(code);
      setIncomingCode("");
      await refresh();
      onWorkersChanged?.();
      setStatus("Remote computer connected. Its available agents can now be selected for the team.");
    } catch {
      setStatus("The remote computer could not be connected. Check that both computers are online and use a fresh code.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="factory-settings__remote" aria-labelledby="remote-computers-title">
      <div>
        <p className="eyebrow">Remote agents</p>
        <h3 id="remote-computers-title">Connected computers</h3>
        <p>Use agents on another Orchestra computer as part of this team.</p>
      </div>

      {loadFailed && (
        <div className="factory-settings__remote-error" role="alert">
          <p>
            <strong>Connected computers could not be loaded.</strong>{" "}
            Sharing this computer and connecting another one are off until they load.
          </p>
          <button type="button" onClick={() => {
            setStatus("Loading connected computers…");
            setLoadAttempt((attempt) => attempt + 1);
          }}>Try again</button>
        </div>
      )}
      {status !== "" && <p className="factory-settings__remote-status" role="status">{status}</p>}
      {workers.length > 0 && (
        <ul className="factory-settings__worker-list" aria-label="Connected computers">
          {workers.map((worker) => (
            <li key={worker.nodeId}>
              <div>
                <strong>{worker.displayName}</strong>
                <small>
                  {worker.enrollmentStatus === "enrolled" ? "Connected" : worker.enrollmentStatus}
                  {" · "}{worker.runtimeProfiles.length} agent runtime{worker.runtimeProfiles.length === 1 ? "" : "s"}
                </small>
                <span>{worker.runtimeProfiles.map(({ displayName, configuredModel }) =>
                  configuredModel === null ? displayName : `${displayName} · ${configuredModel}`
                ).join("; ")}</span>
              </div>
              {worker.enrollmentStatus === "enrolled" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void (async () => {
                    setBusy(true);
                    try {
                      await client.revoke(worker.nodeId);
                      await refresh();
                      onWorkersChanged?.();
                      setStatus("Remote computer disconnected.");
                    } catch {
                      setStatus(`${worker.displayName} could not be disconnected. Try again.`);
                    } finally {
                      setBusy(false);
                    }
                  })()}
                >
                  Disconnect
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {listed && !loadFailed && workers.length === 0 && <p className="settings-empty">No computers are connected yet.</p>}

      <div className="factory-settings__remote-actions">
        <section className="factory-settings__nearby settings-card" aria-labelledby="nearby-computers-title">
          <div className="factory-settings__nearby-heading">
            <div>
              <h4 id="nearby-computers-title">Nearby computers</h4>
              <p>Visible Orchestra computers on this private network. Pairing still requires their code.</p>
            </div>
            <button type="button" disabled={scanning} onClick={() => void scanNearby()}>
              {scanning ? "Scanning…" : "Scan again"}
            </button>
          </div>
          {nearby.length === 0 && !scanning && (
            <p className="factory-settings__nearby-empty">No nearby computers found.</p>
          )}
          {nearby.length > 0 && (
            <ul className="factory-settings__nearby-list">
              {nearby.map((computer) => (
                <li key={computer.discoveryId}>
                  <div>
                    <strong>{computer.displayName}</strong>
                    <small>Nearby at {computer.address} · not connected</small>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedNearbyId(computer.discoveryId);
                      setStatus(`Enter the pairing code shown on ${computer.displayName}. Discovery alone never grants access.`);
                      incomingCodeRef.current?.focus();
                    }}
                  >
                    Pair with code
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* P10SETTINGSDESIGN-01: everything that offers this computer to others sits in one card. */}
        <div className="settings-card settings-remote__share" role="group" aria-labelledby="remote-share-title">
          <p className="settings-card__title" id="remote-share-title">Share this computer</p>
          <div className="factory-settings__reachable-address">
            <label htmlFor="remote-reachable-address">
              Address other computers use to reach this one <span>(optional)</span>
            </label>
            <input
              id="remote-reachable-address"
              type="text"
              value={advertiseHost}
              onChange={(event) => setAdvertiseHost(event.target.value)}
              placeholder="Computer name, LAN address, or VPN address"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <small>Leave blank when this computer's name works on the other machine.</small>
          </div>
          <div className="factory-settings__connect-row">
            <button type="button" disabled={busy || loadFailed} onClick={() => void makeAvailable()}>
              {sharing === "on" ? "Make a new pairing code" : "Test agents and make this computer available"}
            </button>
            <button
              type="button"
              disabled={busy || loadFailed || sharing === "off"}
              onClick={() => void (async () => {
                setBusy(true);
                try {
                  await client.stopSharing();
                  setPairingCode("");
                  setSharing("off");
                  setStatus("Remote agents stopped. Existing sessions were interrupted and old pairing codes no longer work.");
                } catch {
                  setStatus("Remote sharing could not be stopped.");
                } finally {
                  setBusy(false);
                }
              })()}
            >
              Stop sharing this computer
            </button>
          </div>
          <section
            className="factory-settings__sharing-profiles"
            aria-labelledby="remote-sharing-profiles-title"
          >
            <div>
              <h4 id="remote-sharing-profiles-title">Agents this computer can share</h4>
              <p>Each exact agent and model must pass on this Orchestra installation before it is advertised.</p>
            </div>
            {sharingProfiles.length === 0 ? (
              <small>No locally available agent runtimes were found.</small>
            ) : (
              <ul>
                {sharingProfiles.map((profile) => (
                  <li key={profile.capabilityId}>
                    <span
                      className={`factory-settings__qualification-dot factory-settings__qualification-dot--${profile.qualificationStatus}`}
                      aria-hidden="true"
                    />
                    <div>
                      <strong>{profile.configuredModel === null
                        ? profile.displayName
                        : `${profile.displayName} · ${profile.configuredModel}`}</strong>
                      <small>{qualificationLabel(profile)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {pairingCode !== "" && (
            <div className="factory-settings__pairing-code">
              <label htmlFor="remote-pairing-code">Pairing code</label>
              <textarea id="remote-pairing-code" readOnly value={pairingCode} rows={2} />
              {localDiscoveryId !== "" && (
                <small>This computer appears nearby as Orchestra computer {localDiscoveryId.slice(-4).toUpperCase()}.</small>
              )}
              <small>Expires in seven days. Treat it like a password until the computers are connected.</small>
            </div>
          )}
        </div>
        <div className="factory-settings__connect-row factory-settings__connect-another settings-card">
          <label htmlFor="incoming-remote-pairing-code">Connect another computer</label>
          <textarea
            ref={incomingCodeRef}
            id="incoming-remote-pairing-code"
            aria-describedby={selectedNearbyId === "" ? undefined : "selected-nearby-computer"}
            value={incomingCode}
            onChange={(event) => setIncomingCode(event.target.value)}
            placeholder="Paste its Orchestra pairing code"
            rows={2}
          />
          {selectedNearbyId !== "" && (
            <small id="selected-nearby-computer">
              Pairing with Orchestra computer {selectedNearbyId.slice(-4).toUpperCase()}
            </small>
          )}
          <button type="button" disabled={busy || loadFailed} onClick={() => void connect()}>
            Connect computer
          </button>
        </div>
      </div>

    </section>
  );
}

/** Translate the recorded sharing qualification state into a settings label. */
function qualificationLabel(profile: RemoteSharingProfile): string {
  switch (profile.qualificationStatus) {
    case "qualified":
      return "Available for remote sharing";
    case "failed":
      return `Not shareable · ${profile.reasonCode ?? "qualification failed"}`;
    case "stale":
      return "Retest required because the agent identity or qualification age changed";
    default:
      return "Qualification required";
  }
}

export const SettingsRemoteWorkers = memo(SettingsRemoteWorkersView);
