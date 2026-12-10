/** ADR-329: the app's card for agent tools — progress while they install on first launch, and the
 * reason with Try again or Use downloaded packs… if that fails. It shows nothing otherwise. */
import { useEffect, useState } from "react";
import type { RuntimeDependenciesPort, RuntimeSetupStatus } from "../shell/ports.js";
import { actionFailureCode, setupFailureText, setupProgressText } from "./agent-tools-setup.js";
import "./agent-tools-setup.css";

export default function AgentToolsSetup({ runtimeDependencies }: { readonly runtimeDependencies: RuntimeDependenciesPort }) {
  const [status, setStatus] = useState<RuntimeSetupStatus>({ state: "idle" });
  const [actionFailure, setActionFailure] = useState<string>();
  useEffect(() => {
    let active = true;
    let eventObserved = false;
    setStatus({ state: "idle" });
    setActionFailure(undefined);
    const unsubscribe = runtimeDependencies.subscribe?.((next) => {
      if (!active) return;
      eventObserved = true;
      setStatus(next);
      setActionFailure(undefined);
    });
    // An event that arrives first wins over this read of the latest status.
    void runtimeDependencies.status?.().then((next) => {
      if (active && !eventObserved) setStatus(next);
    }).catch(() => undefined);
    return () => { active = false; unsubscribe?.(); };
  }, [runtimeDependencies]);

  /** Start the human's choice; a refusal shows its plain reason in the card. */
  const act = (action: () => Promise<unknown>) => {
    setActionFailure(undefined);
    void action().catch((error: unknown) => setActionFailure(setupFailureText(actionFailureCode(error))));
  };

  if (status.state === "running") {
    const counted = status.stage === "downloading" && status.totalBytes > 0;
    return <aside className="agent-tools-setup" role="status" aria-live="polite" aria-label="Agent tools">
      <div>
        <strong>Getting agent tools ready</strong>
        <p>Agents start once their tools are installed. You can keep working meanwhile.</p>
      </div>
      <div className="agent-tools-setup__progress">
        <progress aria-label={counted ? "Agent tools downloaded" : "Agent tools checked"}
          {...(counted ? { value: status.completedBytes, max: status.totalBytes } : {})} />
        <span>{setupProgressText(status)}</span>
      </div>
    </aside>;
  }
  if (status.state !== "failed") return null;
  return <aside className="agent-tools-setup agent-tools-setup--failed" role="alert" aria-label="Agent tools">
    <div>
      <strong>Agent tools couldn’t be installed</strong>
      <p>{actionFailure ?? setupFailureText(status.code)}</p>
    </div>
    <div className="agent-tools-setup__actions">
      {runtimeDependencies.install !== undefined && <button type="button" className="is-primary"
        onClick={() => act(() => runtimeDependencies.install!())}>Try again</button>}
      {runtimeDependencies.installFromFolder !== undefined && <button type="button"
        onClick={() => act(() => runtimeDependencies.installFromFolder!())}>Use downloaded packs…</button>}
    </div>
  </aside>;
}
