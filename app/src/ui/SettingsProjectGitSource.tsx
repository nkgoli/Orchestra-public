/** Observe the bound Git source and reconnect a missing source through native folder selection without fetching or merging. */

import { useEffect, useRef, useState } from "react";
import {
  projectGitUpstreamConnect, validateProjectGitWorkspaceProjection,
  type ProjectGitUpstreamClientPort, type ProjectGitUpstreamProjection, type ProjectGitWorkspaceProjection,
} from "../core/project-git-upstream.js";
import type { ScopeDescriptor } from "../core/scope.js";
import type { ProjectWorkspaceSelectionPort } from "../shell/ports.js";

const STATUS_LABELS: Readonly<Record<ProjectGitUpstreamProjection["status"], string>> = {
  connected: "Local source connected", missing: "Source connection missing",
  unavailable: "Local source unavailable", notApplicable: "No imported Git source",
};

/** FR-GIT-001/004/006, PM-125/126: observe source refs; only the human connects a folder. */
export function SettingsProjectGitSource({ scope, client, onSelectProjectWorkspace }: {
  readonly scope: ScopeDescriptor;
  readonly client?: ProjectGitUpstreamClientPort;
  readonly onSelectProjectWorkspace?: ProjectWorkspaceSelectionPort["select"];
}) {
  const scopeKey = JSON.stringify([scope.organization, scope.environment, scope.projectId, scope.projectName, scope.dataClassification, scope.authorizationGeneration]);
  const latest = useRef({ scopeKey, client, onSelectProjectWorkspace });
  latest.current = { scopeKey, client, onSelectProjectWorkspace };
  const epoch = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const controller = useRef<AbortController | undefined>(undefined);
  const chooseButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const [snapshot, setSnapshot] = useState<{ readonly scopeKey: string; readonly client: ProjectGitUpstreamClientPort;
    readonly picker: typeof onSelectProjectWorkspace; readonly workspace: ProjectGitWorkspaceProjection | null }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [requiresRefresh, setRequiresRefresh] = useState(false);
  const [nativeUnavailable, setNativeUnavailable] = useState(false);
  const workspace = snapshot?.scopeKey === scopeKey && snapshot.client === client && snapshot.picker === onSelectProjectWorkspace ? snapshot.workspace : undefined;

  /** Reject callbacks after unmount, operation replacement, project change or a change of client/picker. */
  const isCurrent = (operation: number) => mounted.current && epoch.current === operation && latest.current.scopeKey === scopeKey &&
    latest.current.client === client && latest.current.onSelectProjectWorkspace === onSelectProjectWorkspace;

  /** Validate the projection while preserving repository identity, integration coordinates and nondecreasing upstream version. */
  const apply = (value: ProjectGitWorkspaceProjection | null, previous?: ProjectGitWorkspaceProjection | null) => {
    const next = validateProjectGitWorkspaceProjection(value, scope.projectId);
    if (client === undefined || (previous != null && (next === null || next.repositoryId !== previous.repositoryId ||
      next.repositoryGeneration !== previous.repositoryGeneration || next.initialCommit !== previous.initialCommit ||
      next.integrationRef !== previous.integrationRef || next.mode !== previous.mode || next.sourceKind !== previous.sourceKind ||
      next.upstream.version < previous.upstream.version))) throw new Error("PROJECT_GIT_UPSTREAM_STALE_RESPONSE");
    setSnapshot({ scopeKey, client, picker: onSelectProjectWorkspace, workspace: next });
    setRequiresRefresh(false);
  };

  useEffect(() => {
    mounted.current = true;
    const operation = ++epoch.current;
    const request = new AbortController(); controller.current = request;
    pending.current = client !== undefined; setBusy(client !== undefined);
    restoreFocus.current = false;
    setSnapshot(undefined); setFailure(undefined); setRequiresRefresh(false); setNativeUnavailable(false);
    if (client !== undefined) void client.load(scope.projectId, request.signal).then((next) => {
      if (isCurrent(operation)) apply(next);
    }).catch(() => {
      if (isCurrent(operation)) setFailure("Local source status could not be loaded. Refresh to try again.");
    }).finally(() => { if (isCurrent(operation)) { pending.current = false; setBusy(false); } });

    return () => { mounted.current = false; epoch.current += 1; request.abort(); controller.current?.abort(); pending.current = false; };
  }, [scopeKey, client, onSelectProjectWorkspace]);

  useEffect(() => {
    if (!busy && restoreFocus.current) {
      restoreFocus.current = false;
      const target = chooseButton.current?.disabled === false ? chooseButton.current : refreshButton.current;
      if (target?.disabled === false) target.focus();
    }
  }, [busy, snapshot]);

  /** Read current local source observations, retaining the last view and blocking connection actions after a failed refresh. */
  const refresh = async () => {
    if (client === undefined || pending.current) return;
    pending.current = true; setBusy(true); setFailure(undefined);
    const operation = ++epoch.current;
    const request = new AbortController(); controller.current = request;
    try { const next = await client.load(scope.projectId, request.signal); if (isCurrent(operation)) apply(next, workspace); }
    catch { if (isCurrent(operation)) { setRequiresRefresh(true); setFailure("Local source status could not be refreshed. The last observation is still shown."); } }
    finally { if (isCurrent(operation)) { pending.current = false; setBusy(false); } }
  };

  /** Bind a native folder-selection receipt to the existing repository identity; reconcile status before repeating an uncertain command. */
  const chooseSource = async () => {
    if (client === undefined || onSelectProjectWorkspace === undefined || workspace?.upstream.status !== "missing" ||
      pending.current || requiresRefresh || nativeUnavailable) return;
    pending.current = true; setBusy(true); setFailure(undefined); restoreFocus.current = true;
    const operation = ++epoch.current;
    const request = new AbortController(); controller.current = request;
    let commandSent = false;
    try {
      const selection = await onSelectProjectWorkspace("importFolder");
      if (!isCurrent(operation) || selection.status === "cancelled") return;
      if (selection.status !== "selected" || selection.mode !== "importFolder") throw new Error("PROJECT_WORKSPACE_SELECTION_RESPONSE_INVALID");
      const input = projectGitUpstreamConnect({ selectionId: selection.selectionId, repositoryId: workspace.repositoryId, repositoryGeneration: workspace.repositoryGeneration });
      commandSent = true;
      const next = await client.connect(scope.projectId, input, request.signal);
      if (isCurrent(operation)) apply(next, workspace);
    } catch (error) {
      if (isCurrent(operation)) {
        if (!commandSent && error instanceof Error && error.message === "NATIVE_CAPABILITY_UNAVAILABLE") setNativeUnavailable(true);
        setRequiresRefresh(commandSent);
        setFailure(commandSent
          ? "The source connection was not confirmed. Refresh status before trying again; no update or merge is implied."
          : "Folder selection was not completed. No source connection command was sent.");
      }
    } finally { if (isCurrent(operation)) { pending.current = false; setBusy(false); } }
  };

  return <section className="factory-settings__providers factory-settings__git-source settings-card" aria-labelledby="settings-project-git-source-title" aria-busy={busy}>
    <header className="factory-settings__provider-header">
      <div><p className="eyebrow">Current project · {scope.environment}</p><h3 id="settings-project-git-source-title">Local Git source for {scope.projectName}</h3>
        <p>This local source connection is independent of GitHub sign-in.</p></div>
      <button ref={refreshButton} type="button" disabled={client === undefined || busy} onClick={() => void refresh()}>Refresh source status</button>
    </header>
    {client === undefined ? <p className="factory-settings__provider-status">Connect to the local service to inspect this project’s Git source.</p> : <>
      <p className="factory-settings__provider-status" role="status">{workspace === undefined ? busy ? "Loading local source status…" : "Local source status unavailable"
        : workspace === null ? "This project has no Git workspace." : STATUS_LABELS[workspace.upstream.status]}</p>
      {workspace?.upstream.status === "missing" && <>
        <p>The imported project has no saved source connection. Choose the original Git source folder; its imported baseline must still be available.</p>
        <button ref={chooseButton} type="button" disabled={busy || requiresRefresh || onSelectProjectWorkspace === undefined || nativeUnavailable}
          onClick={() => void chooseSource()}>Choose source folder</button>
        {(onSelectProjectWorkspace === undefined || nativeUnavailable) && <p className="factory-settings__provider-status">Native folder selection is unavailable in this host. Open the desktop app to reconnect.</p>}
      </>}
      {workspace?.upstream.status === "unavailable" && <p>The saved source is unavailable. Restore access to it, then refresh this status. Choosing a replacement is not enabled.</p>}
      {workspace?.upstream.status === "notApplicable" && <p>This project was not imported from a Git repository.</p>}
      {workspace?.upstream.status === "connected" && <details>
        <summary>Advertised source refs</summary>
        <p>Last observed local commits, including any locally stored remote-tracking refs. This does not contact the remote.</p>
        {workspace.upstream.refsOmitted !== undefined && workspace.upstream.refsOmitted > 0 && <p>This bounded view omits {workspace.upstream.refsOmitted} additional local refs.</p>}
        {workspace.upstream.refs.length === 0 ? <p>No eligible source refs are currently advertised.</p>
          : <ul>{workspace.upstream.refs.map((reference) => <li key={reference.sourceRef}><code>{reference.sourceRef}</code> · <code>{reference.commitSha}</code></li>)}</ul>}
      </details>}
      {workspace != null && <details>
        <summary>Project Git coordinates</summary>
        <p>Integration ref: <code>{workspace.integrationRef}</code></p>
        {workspace.headUnavailableReason === undefined
          ? <p>Last observed project commit: <code>{workspace.headCommit}</code></p>
          : <p>Current project commit unavailable: <code>{workspace.headUnavailableReason}</code></p>}
        {workspace.upstream.latestReceipt !== undefined && <p>Last imported source: <code>{workspace.upstream.latestReceipt.sourceRef}</code> · <code>{workspace.upstream.latestReceipt.commitSha}</code></p>}
      </details>}
      <p>The connected repository’s project branch is the project head shown in Code. Ordinary commits to that branch appear when its status is read. Refreshing status doesn’t download anything or start agents. Agents merge into that branch only when a Task tells them to.</p>
    </>}
    {failure !== undefined && <p className="factory-settings__provider-status" role="alert">{failure}</p>}
  </section>;
}
