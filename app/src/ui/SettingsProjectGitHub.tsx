/** Manage the current project’s GitHub binding with native credential entry, version fences and stale-response guards. */

import { useEffect, useRef, useState } from "react";
import {
  gitHubCredential, gitHubRepository, validateProjectGitHubProjection, validateGitHubCliAccount,
  type ProjectGitHubClientPort, type ProjectGitHubOperation, type ProjectGitHubProjection, type ProjectGitHubCliAccount,
} from "../core/project-github.js";
import type { ScopeDescriptor } from "../core/scope.js";
import type { KeychainPort } from "../shell/ports.js";

const OPERATION_LABELS: Readonly<Record<ProjectGitHubOperation, string>> = {
  repositoryRead: "Read repository", issuesRead: "Read issues", issuesWrite: "Write issues",
  pullRequestsRead: "Read pull requests", pullRequestsWrite: "Write pull requests",
};
const STATUS_LABELS: Readonly<Record<ProjectGitHubProjection["status"], string>> = {
  disconnected: "Not connected", connected: "Connected", credentialUnavailable: "Credential unavailable", unavailable: "GitHub unavailable",
};

/** FR-GIT-006/UI-168: human-only connection intent with scope-fenced native entry. */
export function SettingsProjectGitHub({ scope, client, keychain }: {
  readonly scope: ScopeDescriptor;
  readonly client?: ProjectGitHubClientPort;
  readonly keychain?: KeychainPort;
}) {
  const scopeKey = JSON.stringify([scope.organization, scope.environment, scope.projectId, scope.projectName, scope.dataClassification, scope.authorizationGeneration]);
  const latest = useRef({ scopeKey, client, keychain });
  latest.current = { scopeKey, client, keychain };
  const epoch = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const controller = useRef<AbortController | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<{ readonly scopeKey: string; readonly client: ProjectGitHubClientPort; readonly keychain: KeychainPort | undefined; readonly projection: ProjectGitHubProjection }>();
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [authentication, setAuthentication] = useState<"githubCli" | "token">("githubCli");
  const [cliAccount, setCliAccount] = useState<ProjectGitHubCliAccount>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [nativeUnavailable, setNativeUnavailable] = useState(false);
  const [requiresRefresh, setRequiresRefresh] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const projection = snapshot?.scopeKey === scopeKey && snapshot.client === client && snapshot.keychain === keychain ? snapshot.projection : undefined;

  /** Accept a response only while the component, operation epoch, project scope and supplied ports still match. */
  const isCurrent = (operation: number) => mounted.current && epoch.current === operation &&
    latest.current.scopeKey === scopeKey && latest.current.client === client && latest.current.keychain === keychain;

  /** Validate the project projection and minimum version before replacing the displayed repository and clearing action fences. */
  const apply = (value: ProjectGitHubProjection, minimumVersion: number) => {
    const next = validateProjectGitHubProjection(value, scope.projectId);
    if (next.version < minimumVersion || client === undefined) throw new Error("PROJECT_GITHUB_STALE_RESPONSE");
    setSnapshot({ scopeKey, client, keychain, projection: next });
    setOwner(next.repository?.owner ?? "");
    setName(next.repository?.name ?? "");
    setRequiresRefresh(false);
    setConfirmDisconnect(false);
  };

  useEffect(() => {
    mounted.current = true;
    const operation = ++epoch.current;
    const request = new AbortController();
    controller.current = request;
    pending.current = client !== undefined;
    setBusy(client !== undefined);
    setSnapshot(undefined); setOwner(""); setName(""); setFailure(undefined);
    setAuthentication("githubCli"); setCliAccount(undefined);
    setRequiresRefresh(false); setConfirmDisconnect(false); setNativeUnavailable(false);
    // Connection status can also inspect gh; avoid contending with its serialized broker.
    if (client !== undefined) void client.load(scope.projectId, request.signal).then(async (next) => {
      if (!isCurrent(operation)) return;
      const account = await client.cliAccount(scope.projectId, request.signal).then(validateGitHubCliAccount).catch(() => ({ status: "unavailable" as const }));
      if (isCurrent(operation)) { apply(next, 0); setCliAccount(account); }
    }).catch(() => {
      if (isCurrent(operation)) setFailure("GitHub status could not be loaded. Refresh to try again.");
    }).finally(() => { if (isCurrent(operation)) { pending.current = false; setBusy(false); } });

    return () => { mounted.current = false; epoch.current += 1; request.abort(); controller.current?.abort(); pending.current = false; };
  }, [scopeKey, client, keychain]);

  /** Reload binding and CLI-account observations sequentially, retaining the last projection if refresh fails. */
  const refresh = async () => {
    if (client === undefined || pending.current) return;
    pending.current = true; setBusy(true); setFailure(undefined);
    setCliAccount(undefined);
    const operation = ++epoch.current;
    const request = new AbortController(); controller.current = request;
    try {
      const next = await client.load(scope.projectId, request.signal);
      if (!isCurrent(operation)) return;
      const account = await client.cliAccount(scope.projectId, request.signal).then(validateGitHubCliAccount).catch(() => ({ status: "unavailable" as const }));
      if (isCurrent(operation)) { apply(next, projection?.version ?? 0); setCliAccount(account); }
    }
    catch { if (isCurrent(operation)) { setRequiresRefresh(true); setFailure("GitHub status could not be refreshed. The last observation is still shown."); } }
    finally { if (isCurrent(operation)) { pending.current = false; setBusy(false); } }
  };

  /** Send one version-fenced connect/disconnect command; require a fresh observation after an uncertain submitted outcome. */
  const mutate = async (action: "connect" | "disconnect") => {
    if (client === undefined || projection === undefined || pending.current || requiresRefresh ||
      (action === "connect" && (authentication === "githubCli" ? cliAccount?.status !== "available" : keychain === undefined || nativeUnavailable))) return;
    const repository = action === "connect" ? draftRepository(owner, name) : projection.repository;
    if (repository === undefined) return;
    pending.current = true; setBusy(true); setFailure(undefined); setConfirmDisconnect(false);
    const operation = ++epoch.current;
    const request = new AbortController(); controller.current = request;
    const fence = { expectedVersion: projection.version, idempotencyKey: `project-github:${action}:${crypto.randomUUID()}` };
    let commandSent = false;
    try {
      let next: ProjectGitHubProjection;
      if (action === "connect") {
        const metadata = authentication === "githubCli" && cliAccount?.status === "available"
          ? { authentication: "githubCli" as const, accountId: cliAccount.accountId, accountLogin: cliAccount.accountLogin }
          : gitHubCredential(await keychain!.beginSecureEntry({ provider: "GitHub", connectionLabel: `${repository.owner}/${repository.name}`, confirmationId: crypto.randomUUID() }));
        if (!isCurrent(operation)) return;
        commandSent = true;
        next = await client.connect(scope.projectId, { ...fence, repository, ...metadata }, request.signal);
      } else {
        commandSent = true;
        next = await client.disconnect(scope.projectId, fence, request.signal);
      }
      if (isCurrent(operation)) apply(next, projection.version + 1);
    } catch (error) {
      if (isCurrent(operation)) {
        if (!commandSent && error instanceof Error && error.message === "NATIVE_CAPABILITY_UNAVAILABLE") setNativeUnavailable(true);
        setRequiresRefresh(commandSent);
        setFailure(commandSent
          ? "The GitHub action was not confirmed. Refresh status before another action; do not assume the connection changed."
          : "Secure entry was not completed. No GitHub connection command was sent.");
      }
    } finally { if (isCurrent(operation)) { pending.current = false; setBusy(false); } }
  };

  const protectedEntryAvailable = keychain !== undefined && !nativeUnavailable;
  const authenticationAvailable = authentication === "githubCli" ? cliAccount?.status === "available" : protectedEntryAvailable;
  const canConnect = projection !== undefined && (authentication === "githubCli" || projection.status !== "unavailable") && authenticationAvailable && !busy && !requiresRefresh && draftRepository(owner, name) !== undefined;
  return <section className="factory-settings__providers factory-settings__github settings-card" aria-labelledby="settings-project-github-title" aria-busy={busy}>
    <header className="factory-settings__provider-header">
      <div><p className="eyebrow">Current project · {scope.environment}</p><h3 id="settings-project-github-title">GitHub for {scope.projectName}</h3>
        <p>This repository connection is separate from GitHub Copilot and other model-provider accounts.</p></div>
      <button type="button" disabled={client === undefined || busy} onClick={() => void refresh()}>Refresh GitHub status</button>
    </header>
    {client === undefined ? <p className="factory-settings__provider-status">Connect to the local service to manage this project’s GitHub connection.</p> : <>
      <p className="factory-settings__provider-status" role="status">{projection === undefined ? busy ? "Loading GitHub status…" : "GitHub status unavailable" : STATUS_LABELS[projection.status]}</p>
      {projection?.repository !== undefined && <p>Repository: <strong>{projection.repository.owner}/{projection.repository.name}</strong> · github.com</p>}
      {projection?.authentication === "githubCli" && <p>Connected using GitHub CLI as <strong>{projection.accountLogin}</strong>.</p>}
      {projection?.credentialRef !== undefined && <p>Connected using a protected token (advanced).</p>}
      {projection?.notice !== undefined && <p className="factory-settings__provider-status">{projection.notice}</p>}
      {projection?.status === "connected" && <section aria-label="GitHub permissions"><h4>Enabled operations</h4>
        <p>GitHub checks account permissions on each operation. Writes also require an explicit Agent grant for the exact Task.</p>
        {projection.operations.length === 0 ? <p>No operations are currently enabled.</p> : <ul>{projection.operations.map((operation) => <li key={operation}>{OPERATION_LABELS[operation]}</li>)}</ul>}</section>}
      <p>Connecting GitHub doesn’t let agents push or publish on their own. That still needs a Task that asks for it.</p>
      {authentication === "token" && !protectedEntryAvailable && <p className="factory-settings__provider-status">Protected credential entry is unavailable in this host. Open the desktop app to connect with a token.</p>}
      <form className="factory-settings__provider-form" onSubmit={(event) => { event.preventDefault(); if (canConnect) void mutate("connect"); }}>
        <div className="factory-settings__provider-form-intro"><h4>{projection?.repository === undefined ? "Connect a repository" : "Reconnect or change repository"}</h4>
          <label>Authentication<select value={authentication} disabled={busy || requiresRefresh} onChange={(event) => setAuthentication(event.target.value === "token" ? "token" : "githubCli")}>
            <option value="githubCli">Use existing GitHub CLI login</option>
            <option value="token">Advanced: protected token connection</option>
          </select></label>
          {authentication === "githubCli" ? <>
            <p>GitHub CLI (gh) manages authentication in its existing credential store. No new token or MCP setup is required.</p>
            <p role="status">{projection === undefined || cliAccount === undefined ? busy ? "Checking GitHub CLI login…" : "GitHub CLI status could not be checked. Refresh GitHub status to try again."
              : cliAccount.status === "available" ? `Available GitHub CLI account: ${cliAccount.accountLogin}. Connect to use this account for this repository.`
              : cliAccount.status === "loginRequired" ? "No authenticated GitHub CLI account is available. Run gh auth login in your terminal, then refresh GitHub status."
              : "GitHub CLI is unavailable. Install or enable gh on this host, then refresh GitHub status."}</p>
          </> : <p>This advanced path uses the optional GitHub MCP adapter and protected native token entry. Never paste a token into this form or chat.</p>}
          <p id="project-github-entry-hint">Enter an owner and repository name, not a URL. Connecting binds this project to the selected authentication and repository.</p></div>
        <label>GitHub owner<input value={owner} maxLength={39} autoComplete="off" spellCheck={false} aria-describedby="project-github-entry-hint"
          disabled={projection === undefined || busy || requiresRefresh} onChange={(event) => setOwner(event.target.value)} /></label>
        <label>Repository name<input value={name} maxLength={100} autoComplete="off" spellCheck={false} aria-describedby="project-github-entry-hint"
          disabled={projection === undefined || busy || requiresRefresh} onChange={(event) => setName(event.target.value)} /></label>
        <button type="submit" className="factory-settings__provider-primary" disabled={!canConnect}>{projection?.repository === undefined ? "Connect GitHub" : "Reconnect GitHub"}</button>
      </form>
      {projection?.repository !== undefined && <div className="factory-settings__provider-actions">
        {confirmDisconnect ? <>
          <p>Disconnect {projection.repository.owner}/{projection.repository.name} from {scope.projectName}? {projection.authentication === "githubCli" ? "The GitHub CLI login is not removed." : "The protected vault credential is not deleted."}</p>
          <button type="button" disabled={busy || requiresRefresh} onClick={() => void mutate("disconnect")}>Confirm disconnect</button>
          <button type="button" disabled={busy} onClick={() => setConfirmDisconnect(false)}>Cancel</button>
        </> : <button type="button" disabled={busy || requiresRefresh} onClick={() => setConfirmDisconnect(true)}>Disconnect GitHub</button>}
      </div>}
    </>}
    {failure !== undefined && <p className="factory-settings__provider-status" role="alert">{failure}</p>}
  </section>;
}

/** Normalize the owner/name draft through the domain validator, returning no candidate for invalid input. */
function draftRepository(owner: string, name: string) {
  try { return gitHubRepository({ owner: owner.trim(), name: name.trim() }); } catch { return undefined; }
}
