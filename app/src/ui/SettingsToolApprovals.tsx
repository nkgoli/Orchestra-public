/** A persistent, local human choice for the current project's eligible Task tool requests. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProjectToolApproval } from "@orchestra/schemas/wire/tool-permissions";
import { ToolPermissionsClient } from "../client/tool-permissions.js";
import type { ScopeDescriptor } from "../core/scope.js";
import type { ConnectionBootstrap } from "../shell/ports.js";

export function SettingsToolApprovals({ bootstrap, scope }: {
  readonly bootstrap: ConnectionBootstrap;
  readonly scope: ScopeDescriptor;
}) {
  const descriptionId = useId();
  const client = useMemo(() => new ToolPermissionsClient(bootstrap, scope.projectId), [bootstrap, scope.projectId]);
  const [approval, setApproval] = useState<ProjectToolApproval>();
  const [loadingError, setLoadingError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setApproval(undefined);
    setSaving(false);
    setLoadingError(undefined);
    void client.list(AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)])).then(state => {
      if (controller.signal.aborted) return;
      if (state?.projectApproval === undefined) setLoadingError("This service does not support project tool approvals.");
      else setApproval(state.projectApproval);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadingError("Orchestra couldn’t load project tool approvals.");
    });
    return () => controller.abort();
  }, [client, refresh]);

  async function save(enabled: boolean): Promise<void> {
    const controller = lifetime.current;
    if (controller === undefined || controller.signal.aborted || approval === undefined || saving) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const result = await client.setProjectApproval(enabled, approval.version,
        AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
      if (controller.signal.aborted) return;
      if (result === "conflict") {
        setNotice("Project approval changed elsewhere. Check the latest setting before trying again.");
        setRefresh(value => value + 1);
      } else {
        setApproval(result);
        setNotice(result.enabled ? "Project approval is on." : "Project approval is off.");
      }
    } catch {
      if (!controller.signal.aborted) {
        setNotice("Orchestra couldn’t confirm your change. Check the latest setting before trying again.");
        setRefresh(value => value + 1);
      }
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return <section className="factory-settings__providers" aria-label="Tool approvals">
    {loadingError !== undefined ? <div role="alert">{loadingError} <button type="button"
      onClick={() => setRefresh(value => value + 1)}>Try again</button></div>
      : approval === undefined ? <p role="status">Loading tool approvals…</p>
      : <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row__text">
            <label className="settings-row__label" htmlFor="project-tool-approval">Approve for this project</label>
            <p id={descriptionId} className="settings-row__help">Automatically approve eligible tool requests from all agents
              working on Tasks in <strong>{scope.projectName}</strong>. This includes pending requests and future Tasks,
              even after you restart Orchestra. You can also change it with <strong>Approve for me</strong> next to <strong>+</strong> in Project Chat.</p>
          </div>
          <input type="checkbox" className="settings-switch" id="project-tool-approval" checked={approval.enabled}
            aria-describedby={descriptionId} disabled={saving} onChange={event => void save(event.target.checked)} />
        </div>
      </div>}
    {notice && <p role="status">{notice}</p>}
    <p className="settings-footnote">Off by default. Turning this off keeps existing turn approvals and the timer for
      unanswered requests. Release approvals and regular Manager conversations stay separate.</p>
  </section>;
}
