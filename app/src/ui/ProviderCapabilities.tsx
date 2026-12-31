/** Read-only until confirmed. A live check always names one provider account, model and runtime. */
import { useEffect, useRef, useState } from "react";
import type { ProviderAccountClientPort } from "../client/provider-accounts.js";
import type { ProviderRuntime } from "../core/provider-account.js";
import { capabilityFailure, type CapabilitySnapshot, type CapabilityState } from "../core/provider-capabilities.js";
import "./provider-capabilities.css";

type Props = {
  runtime: ProviderRuntime;
  client: Pick<ProviderAccountClientPort, "providerCapabilities" | "testProviderCapabilities">;
  version: number;
  disabled?: boolean;
};
const labels = { tools: "Tool use", editing: "File edits", resume: "Session recovery", vision: "Image input" };
const status: Record<CapabilityState, string> = {
  verified: "Verified", unproven: "Not verified", untested: "Untested", notAdvertised: "Not advertised",
};
const stages = { provider: "Startup", workspace: "File check", resume: "Session recovery", vision: "Image input" };

/** Only installed providers supported by the managed probe expose the live action. */
export function ProviderCapabilities(props: Props) {
  const [open, setOpen] = useState(false);
  const { runtime, version, client } = props;
  if (!client.providerCapabilities || !client.testProviderCapabilities ||
      !["codex-cli", "claude-code-cli", "muse-code-cli", "github-copilot-cli", "ollama-local"].includes(runtime.runtimeKind)) return null;
  return <details className="provider-capabilities" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Capability checks</summary>
    {open && <CapabilityPanel {...props} key={JSON.stringify([version, runtime.runtimeKind, runtime.runtimeVersion, runtime.state, runtime.observedAt])} />}
  </details>;
}

function CapabilityPanel({ client, runtime, version, disabled }: Props) {
  const [snapshot, setSnapshot] = useState<CapabilitySnapshot>();
  const [chosen, setChosen] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(false);
  const [sending, setSending] = useState(false);
  const [reload, setReload] = useState(0);
  const posting = useRef(false);
  const { runtimeKind, runtimeVersion } = runtime;
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await client.providerCapabilities!(runtimeKind);
        if (!current) return;
        setSnapshot(next);
        if (next.busy) timer = setTimeout(() => void read(), 2500);
      } catch { if (current) setError(true); }
    }
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [client, runtimeKind, reload]);

  async function run(modelId: string, confirmationId: string) {
    if (posting.current) return;
    posting.current = true;
    setSending(true);
    setConfirming(false);
    try {
      const started = await client.testProviderCapabilities!({ runtimeKind, modelId, confirmationId, acceptLiveUsage: true });
      setSnapshot(started);
      setReload(value => value + 1);
    } catch { setError(true); }
    finally { posting.current = false; setSending(false); }
  }

  if (error) return <div className="provider-capabilities__actions">
    <span role="alert">Couldn’t confirm the latest status. Reload results before testing again.</span>
    <button type="button" onClick={() => { setError(false); setSnapshot(undefined); setReload(value => value + 1); }}>Reload results</button>
  </div>;
  if (!snapshot) return <p role="status">Reading saved results…</p>;
  const { models, busy, confirmationId } = snapshot;
  const current = snapshot.version === version && snapshot.runtimeVersion === (runtimeVersion ?? "");
  const preferred = runtime.models.find(model => model.isDefault)?.id;
  const selected = models.find(item => item.modelId === chosen)
    ?? models.find(item => item.modelId === (busy?.runtimeKind === runtimeKind ? busy.modelId : preferred) && item.testable)
    ?? models.find(item => item.testable) ?? models[0];
  const result = selected?.measurement;
  const report = result?.report;
  const stale = !!result && (!current || result.stale || result.runtimeVersion !== runtimeVersion);
  const canTest = selected?.testable && current && !disabled && !sending && !busy && !!confirmationId;
  const local = runtimeKind === "ollama-local";

  return <section className="provider-capabilities__body" aria-label={runtime.displayName + " capability results"}>
    {selected && <div className="provider-capabilities__actions">
      <select aria-label="Model to check" value={selected.modelId} disabled={sending}
        onChange={event => { setChosen(event.target.value); setConfirming(false); }}>
        {models.map(({ modelId, testable, measurement }) => {
          const label = runtime.models.find(model => model.id === modelId)?.label;
          return <option key={modelId} value={modelId}>{label && label !== modelId ? label + " · " : ""}{modelId}
            {!testable ? " (unavailable)" : !measurement ? " (untested)" : measurement.stale ? " (stale)" : ""}</option>;
        })}
      </select>
      <span>Runtime {runtimeVersion || "unknown"}</span>
    </div>}
    <div className="provider-capabilities__result" aria-live="polite">
      {busy && <p role="status">Checking {busy.modelId} on {busy.runtimeKind}. You can leave Settings.</p>}
      {snapshot.storageFailure && <p role="alert">Saved results couldn’t be read or updated on this device.</p>}
      {!current && <p role="alert">Configuration changed. Refresh the provider before checking again.</p>}
      {stale && <p className="provider-capabilities__stale">Stale results · The configuration changed. Retest before relying on these results.</p>}
      {result ? <p>Last checked <time dateTime={result.checkedAt}>{new Date(result.checkedAt).toLocaleString()}</time>
        {" · Runtime "}{result.runtimeVersion} · {report!.turnsRequested} {report!.turnsRequested === 1 ? "turn" : "turns"} requested</p>
        : <p>No checks recorded for {selected?.modelId ?? runtime.displayName}.</p>}
      <dl data-stale={stale}>
        {(["tools", "editing", "resume", "vision"] as const).map(key => {
          const stopped = report?.stoppedAt;
          const failed = (stopped === "workspace" && (key === "tools" || key === "editing") && report?.[key] === "untested") || stopped === key;
          const verdict = report?.[key] ?? "untested";
          return <div key={key}><dt>{labels[key]}</dt><dd data-state={failed ? "failed" : verdict}>
            {failed ? "Failed" : status[verdict]}
          </dd></div>;
        })}
      </dl>
      {report?.reason && <p role="alert">{stages[report.stoppedAt ?? "provider"]} failed. {capabilityFailure(report.reason)}</p>}
    </div>
    {!selected?.testable ? <p>{local ? "Choose an enabled local Ollama model. Cloud models can’t be checked here."
      : "Connect the provider, enable a specific model and refresh the list to run a check."}</p>
      : confirming && canTest ? <div className="provider-capabilities__confirm">
        <p>Run up to 3 turns with <strong>{runtime.displayName} · {selected.modelId}</strong>?
          {local ? " Uses your local Ollama server." : " Uses the signed-in CLI account and may consume credits or subscription quota."}
          {" "}Only generated test files, prompts and a sample image are used. Project files stay out of the check.</p>
        <div className="provider-capabilities__actions">
          <button type="button" onClick={() => setConfirming(false)}>Cancel</button>
          <button type="button" className="factory-settings__provider-primary" onClick={() => void run(selected.modelId, confirmationId!)}>Run live check</button>
        </div>
      </div> : <button type="button" disabled={!canTest} onClick={() => setConfirming(true)}>
        {sending ? "Starting…" : result ? "Retest model" : "Test model"}
      </button>}
  </section>;
}
