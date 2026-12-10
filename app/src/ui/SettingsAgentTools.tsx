/** ADR-346/P10TOOLCALLS-01: which of the agents' own MCP servers and connectors the current project allows. */
import { useEffect, useState } from "react";
import type { ProjectAgentToolsView } from "@orchestra/schemas/wire/agent-tools";
import type { ProjectAgentToolsClientPort } from "../core/agent-tools-port.js";
import type { ScopeDescriptor } from "../core/scope.js";
import "./settings-limits.css";
import "./settings-agent-tools.css";

/** Why the service refused a list, in words; the person's choices stay in the form. */
const REFUSALS: Readonly<Record<string, string>> = {
  AGENT_TOOLS_NAME_INVALID: "Server names use letters, digits, - and _ only, up to 128 characters.",
  AGENT_TOOLS_NAME_RESERVED: "Orchestra's own server cannot be blocked.",
  AGENT_TOOLS_TOO_MANY: "A project can block at most 64 servers.",
  AGENT_TOOLS_CHANGED: "The list changed elsewhere. It was reloaded, so check it and save again.",
};

const SERVER_NAME = /^[A-Za-z0-9_-]{1,128}$/u;

/** Edit the project's blocked servers against the service's versioned record; a stale version reloads. */
export function SettingsAgentTools({ scope, client }: { readonly scope: ScopeDescriptor; readonly client?: ProjectAgentToolsClientPort }) {
  const projectId = scope.projectId;
  const [view, setView] = useState<{ readonly projectId: string; readonly value: ProjectAgentToolsView }>();
  const [blocked, setBlocked] = useState<readonly string[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  /** Show a saved list and put it in the form. */
  const accept = (id: string, next: ProjectAgentToolsView): void => { setView({ projectId: id, value: next }); setBlocked(next.blocked); };

  useEffect(() => {
    setView(undefined); setBlocked([]); setName(""); setError(undefined); setStatus(undefined);
    if (client === undefined) return;
    const controller = new AbortController();
    client.load(projectId, controller.signal).then((next) => accept(projectId, next))
      .catch(() => { if (!controller.signal.aborted) setError("The list could not be loaded."); });
    return () => controller.abort();
  }, [client, projectId]);

  if (client === undefined) {
    return <section className="factory-settings__unavailable"><h3>Own tools</h3><p>Own tools need a connected service.</p></section>;
  }
  const current = view?.projectId === projectId ? view.value : undefined;
  const servers = current === undefined ? [] : [...current.servers.map(({ name: server, firstSeenAt }) => ({ name: server, firstSeenAt })),
    ...blocked.filter((server) => !current.servers.some((entry) => entry.name === server)).map((server) => ({ name: server, firstSeenAt: undefined }))];
  const changed = current !== undefined && JSON.stringify([...blocked].sort()) !== JSON.stringify([...current.blocked].sort());
  const typed = name.trim();
  const typedValid = SERVER_NAME.test(typed) && typed !== "orchestra";

  /** Allow or block one server in the form. */
  const toggle = (server: string, allowed: boolean): void => setBlocked((before) => allowed ? before.filter((entry) => entry !== server)
    : before.includes(server) ? before : [...before, server]);

  /** Save the whole list at once under the record version; a refusal keeps the form as chosen. */
  const save = async (): Promise<void> => {
    if (current === undefined || !changed) return;
    setBusy(true); setError(undefined); setStatus(undefined);
    try {
      accept(projectId, await client.save(projectId, current.version, blocked));
      setStatus(blocked.length === 0 ? "Saved. Agents use every server their own settings name." : "Saved. Agents that start from now on go without the blocked servers.");
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      setError(REFUSALS[code] ?? "The list could not be saved.");
      if (code === "AGENT_TOOLS_CHANGED") await client.load(projectId).then((next) => accept(projectId, next)).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="factory-settings__providers settings-limits settings-agent-tools" aria-label="Own tools">
      <header className="factory-settings__provider-header"><div>
        <p>Codex and Claude also use MCP servers, connectors and plugins from their own settings. These are the ones this project&apos;s
          agents have called. Switch one off to start this project&apos;s agents without it.</p>
      </div></header>
      {error && <p role="alert">{error}</p>}{status && <p role="status">{status}</p>}
      {current === undefined && !error && <p role="status">Loading own tools…</p>}
      {current !== undefined && (
        <form className="settings-limits__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <fieldset className="settings-limits__group">
            <legend>Own tools in {scope.projectName}</legend>
            {servers.length === 0 && <p className="settings-limits__about settings-empty">No agent has called a server of its own in this project yet.</p>}
            {servers.length > 0 && <ul className="settings-agent-tools__list">
              {servers.map((server) => (
                <li key={server.name} className="settings-row">
                  {/* The label holds the server's name and its switch; the row places them apart. */}
                  <label className="settings-agent-tools__server">
                    <input className="settings-switch" type="checkbox" checked={!blocked.includes(server.name)} disabled={busy}
                      onChange={(event) => toggle(server.name, event.target.checked)} />
                    <span>{server.name}</span>
                  </label>
                  <small>{blocked.includes(server.name) ? "Blocked" : "Allowed"}{server.firstSeenAt === undefined ? " · not used yet"
                    : ` · first used ${new Date(server.firstSeenAt).toLocaleDateString()}`}</small>
                </li>
              ))}
            </ul>}
            <div className="settings-agent-tools__add settings-row">
              <div className="settings-row__text">
                <label className="settings-row__label" htmlFor="agent-tools-name">Block another server by name</label>
                {typed !== "" && !typedValid && <p className="settings-limits__range" role="alert">
                  {typed === "orchestra" ? REFUSALS["AGENT_TOOLS_NAME_RESERVED"] : REFUSALS["AGENT_TOOLS_NAME_INVALID"]}</p>}
              </div>
              <div className="settings-agent-tools__add-field">
                <input id="agent-tools-name" type="text" value={name} disabled={busy} spellCheck={false} placeholder="github"
                  maxLength={current.limits.name} onChange={(event) => setName(event.target.value)} />
                <button type="button" disabled={busy || !typedValid || blocked.length >= current.limits.blocked}
                  onClick={() => { toggle(typed, false); setName(""); }}>Block</button>
              </div>
            </div>
          </fieldset>
          <p className="settings-limits__about settings-footnote">Applies to agents that start after you save. Claude starts without a blocked server&apos;s tools,
            subagents included. Codex switches off a blocked server its own configuration names. Each Task&apos;s calls show in its Task details.</p>
          <div className="settings-limits__actions">
            <button className="factory-settings__provider-primary" type="submit" disabled={busy || !changed}>Save</button>
          </div>
        </form>
      )}
    </section>
  );
}
