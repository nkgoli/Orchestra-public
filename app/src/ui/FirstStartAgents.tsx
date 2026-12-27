/**
 * First start: show the agents and MCP servers already on this computer, offer sign-in where one is needed, and point to
 * the official download pages when no agent is found. The service discovers and signs in; this view never installs a program,
 * picks an agent or holds back project creation.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { settingsProviderAccountClient, type ProviderAccountClientPort } from "../client/provider-accounts.js";
import { OwnMcpServersClient, type OwnMcpServerGroup, type OwnMcpServersClientPort } from "../client/own-mcp-servers.js";
import { AGENT_DOWNLOADS, type AgentDownload } from "../core/agent-downloads.js";
import type { ProviderAccountProjection, ProviderRuntime } from "../core/provider-account.js";
import type { AgentDownloadsPort, ConnectionBootstrap, RuntimeDependenciesPort, RuntimeSetupStatus } from "../shell/ports.js";
import { AgentSignInControls } from "./AgentSignInControls.js";
import "./first-start-agents.css";

const POLL_MS = 2_000;

export interface FirstStartAgentsProps {
  readonly bootstrap: ConnectionBootstrap;
  /** Settings can add an account; its last observation is adopted when it closes. */
  readonly settingsOpen: boolean;
  readonly onOpenSettings: (tab: "agents" | "mcp") => void;
  readonly runtimeDependencies?: RuntimeDependenciesPort;
  readonly agentDownloads?: AgentDownloadsPort;
  /** Replaceable for tests; the defaults talk to the local service. */
  readonly client?: ProviderAccountClientPort;
  readonly ownServers?: OwnMcpServersClientPort;
}

/** What one agent's row says. `usable` means a project can choose it now. */
interface AgentRow {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly tone: "ready" | "action" | "waiting";
  readonly detail?: string;
  readonly usable: boolean;
  readonly runtime?: ProviderRuntime;
}

/** Discover once on mount, follow a running check or sign-in, and look again when the person returns from a download page. */
export default function FirstStartAgents({ bootstrap, settingsOpen, onOpenSettings, runtimeDependencies, agentDownloads,
  client: suppliedClient, ownServers: suppliedServers }: FirstStartAgentsProps) {
  const client = useMemo(() => suppliedClient ?? settingsProviderAccountClient(bootstrap), [bootstrap, suppliedClient]);
  const ownServers = useMemo(() => suppliedServers ?? new OwnMcpServersClient(bootstrap), [bootstrap, suppliedServers]);
  const [projection, setProjection] = useState<ProviderAccountProjection | undefined>(() => client.cachedProjection);
  const [localModels, setLocalModels] = useState<number>();
  const [checking, setChecking] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [servers, setServers] = useState<readonly OwnMcpServerGroup[] | "failed">();
  const [setup, setSetup] = useState<RuntimeSetupStatus["state"]>("idle");
  const [unopened, setUnopened] = useState<AgentDownload>();
  const latest = useRef(0);
  const visitedDownload = useRef(false);

  /** Run one check of agents and servers. A newer check owns the result, and a failure keeps what was already shown. */
  const check = useCallback(async (read: () => Promise<ProviderAccountProjection>) => {
    const request = ++latest.current;
    setChecking(true);
    setFailed(false);
    void ownServers.load().then(
      (next) => { if (request === latest.current) setServers(next); },
      () => { if (request === latest.current) setServers("failed"); },
    );
    try {
      const next = await read();
      if (request !== latest.current) return;
      setProjection(next);
      setLocalModels(localOllamaModels(next));
    } catch {
      if (request === latest.current) setFailed(true);
    } finally {
      if (request === latest.current) setChecking(false);
    }
  }, [ownServers]);
  const checkAgain = useCallback(() => check(() => client.refresh()), [check, client]);

  useEffect(() => {
    void check(async () => {
      const found = await (client.discoverRemaining?.() ?? client.refresh());
      // A saved result lists only the Ollama models chosen in Settings, so confirm with a full check before saying there are none.
      return localOllamaModels(found) === 0 ? client.refresh() : found;
    });
    return () => { latest.current += 1; };
  }, [check, client]);

  // Agents can't be checked fully until their tools are installed, so the first launch looks again once they are.
  useEffect(() => {
    let previous: RuntimeSetupStatus["state"] = "idle";
    return runtimeDependencies?.subscribe?.(({ state }) => {
      const finished = state === "installed" && (previous === "running" || previous === "failed");
      previous = state;
      setSetup(state);
      if (finished) void checkAgain();
    });
  }, [runtimeDependencies, checkAgain]);

  useEffect(() => {
    if (!settingsOpen && client.cachedProjection !== undefined) setProjection(client.cachedProjection);
  }, [settingsOpen, client]);

  useEffect(() => {
    const onFocus = () => {
      if (!visitedDownload.current || checking) return;
      visitedDownload.current = false;
      void checkAgain();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [checking, checkAgain]);

  // These reads never probe an agent; they show each result as the running check or sign-in saves it.
  const signingIn = projection?.runtimes?.some(({ signIn }) => signIn?.state === "inProgress") === true;
  useEffect(() => {
    if (!checking && !signingIn) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const follow = async () => {
      try {
        const next = await client.load(controller.signal);
        if (!controller.signal.aborted) setProjection(next);
      } catch { /* The running check reports failure; a missed read keeps the last view. */ }
      if (!controller.signal.aborted) timer = setTimeout(() => void follow(), POLL_MS);
    };
    timer = setTimeout(() => void follow(), POLL_MS);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [checking, signingIn, client]);

  const installing = setup === "running";
  const rows = agentRows(projection, localModels, installing);
  const missing = AGENT_DOWNLOADS.filter(({ id }) => !rows.some((row) => row.id === id));
  const usable = rows.filter((row) => row.usable);
  const looking = checking && usable.length === 0;
  const heading = usable.length > 0 ? "Agents on this computer"
    : looking || installing && rows.length === 0 ? "Looking for agents on this computer…"
      : failed && rows.length === 0 ? "Orchestra couldn’t check for agents"
        : rows.some((row) => row.tone === "action") ? "Finish setting up an agent"
          : rows.length > 0 ? "No agent is ready yet" : "Get an agent to start";
  const intro = usable.length > 0 ? "These can run your projects."
    : looking || installing && rows.length === 0 ? "Checking Claude Code, Codex, GitHub Copilot, Muse Code and Ollama."
      : failed && rows.length === 0 ? "Check again, or choose an agent below if you don’t have one yet."
        : rows.length > 0 ? "Your projects need one agent that’s ready to run."
          : "Orchestra runs your projects with an agent, and none was found here. Get one, sign in, then come back.";

  /** Open the official page; a browser that doesn't open leaves its address to copy. */
  const openDownload = async (download: AgentDownload) => {
    visitedDownload.current = true;
    setUnopened(undefined);
    try { await agentDownloads!.open(download.id); } catch { setUnopened(download); }
  };
  const downloads = <ul className="first-start-agents__list" aria-label="Agents to get">
    {missing.map((download) => <li key={download.id}>
      <div><strong>{download.name}</strong><small>{download.needs}</small></div>
      {agentDownloads === undefined
        ? <a href={download.url} target="_blank" rel="noopener noreferrer" aria-label={`Get ${download.name}`}
          onClick={() => { visitedDownload.current = true; }}>Get</a>
        : <button type="button" aria-label={`Get ${download.name}`} onClick={() => void openDownload(download)}>Get</button>}
    </li>)}
  </ul>;
  const apiKey = <button type="button" className="first-start-agents__link" onClick={() => onOpenSettings("agents")}>Use an API key instead</button>;

  return <section className="first-start-agents" aria-labelledby="first-start-agents-title" aria-busy={checking}>
    <header>
      <div role="status">
        <h2 id="first-start-agents-title">{heading}</h2>
        <p>{intro}</p>
      </div>
      <button type="button" disabled={checking || busy} onClick={() => void checkAgain()}>{checking ? "Checking…" : "Check again"}</button>
    </header>
    {failed && rows.length > 0 && <p role="alert">The last check didn’t finish. What was found before is still shown.</p>}
    {rows.length > 0 && <ul className="first-start-agents__list" aria-label="Agents found">
      {rows.map((row) => <li key={row.id}>
        <div>
          <strong>{row.name}</strong>
          {row.detail !== undefined && <small>{row.detail}</small>}
          {row.tone === "action" && row.runtime !== undefined && <AgentSignInControls runtime={row.runtime} client={client} busy={busy}
            onBusy={setBusy} onChange={setProjection} />}
        </div>
        <span data-tone={row.tone}>{row.status}</span>
      </li>)}
    </ul>}
    {unopened !== undefined && <p role="alert">Your browser didn’t open. Go to <code>{unopened.url}</code> to get {unopened.name}.</p>}
    {usable.length > 0 && missing.length > 0 && !checking && <details>
      <summary>Add another agent</summary>
      {downloads}{apiKey}
    </details>}
    {usable.length === 0 && !looking && !(installing && rows.length === 0) && <>
      {rows.length > 0 && missing.length > 0 && <h3>Or get another agent</h3>}
      {downloads}{apiKey}
    </>}
    <OwnServers servers={servers} onOpenSettings={onOpenSettings} />
  </section>;
}

/** The servers agents bring themselves. Having none is fine, so this never asks the person to add one. */
function OwnServers({ servers, onOpenSettings }: { readonly servers: readonly OwnMcpServerGroup[] | "failed" | undefined;
  readonly onOpenSettings: FirstStartAgentsProps["onOpenSettings"] }) {
  if (servers === undefined) return null;
  const groups = servers === "failed" ? [] : servers;
  const found = groups.filter((group) => group.servers.length > 0);
  const unreadable = groups.filter((group) => group.unreadable).map((group) => group.agentName);
  return <div className="first-start-agents__servers">
    <h3>MCP servers</h3>
    {servers === "failed" ? <p>Orchestra couldn’t check your agents’ MCP servers. They still work as usual.</p>
      : found.length === 0 && unreadable.length === 0 ? <p>None found in your agents’ settings. Orchestra’s built-in tools work without any.</p> : null}
    {found.length > 0 && <>
      <p>Each agent brings these from its own settings. In a project, <strong>Settings → Own tools</strong> controls which ones it can use.</p>
      <dl>{found.map((group) => <div key={group.agentName}><dt>{group.agentName}</dt><dd>{group.servers.join(", ")}</dd></div>)}</dl>
    </>}
    {unreadable.length > 0 && <p>The MCP settings for {unreadable.join(" and ")} couldn’t be read.</p>}
    <button type="button" className="first-start-agents__link" onClick={() => onOpenSettings("mcp")}>Add an MCP server</button>
  </div>;
}

/** Count a running Ollama's own models; undefined when it isn't running. */
function localOllamaModels({ runtimes }: ProviderAccountProjection): number | undefined {
  const ollama = runtimes?.find(({ runtimeKind }) => runtimeKind === "ollama-local");
  return ollama?.state === "ready" ? ollama.models.filter(({ hosting }) => hosting !== "cloud").length : undefined;
}

/** Turn saved observations into rows, leaving out agents that aren't installed. An unfinished check is never shown as missing or ready. */
function agentRows(projection: ProviderAccountProjection | undefined, localModels: number | undefined, installing: boolean): readonly AgentRow[] {
  const rows = AGENT_DOWNLOADS.flatMap(({ id, name }): AgentRow[] => {
    const runtime = projection?.runtimes?.find(({ runtimeKind }) => runtimeKind === id);
    if (runtime === undefined || runtime.discoveryState === "notChecked" || runtime.discoveryState === "checking") return [];
    const row = { id, name, runtime };
    if (id === "ollama-local") {
      // An Ollama that isn't running looks the same as one that isn't installed.
      if (runtime.state !== "ready") return [];
      return localModels === 0
        ? [{ ...row, status: "Needs a model", tone: "action", usable: false, detail: "Pull a model in Ollama, or sign in there to use its cloud models." }]
        : [{ ...row, status: "Running", tone: "ready", usable: true,
          ...(localModels === undefined ? {} : { detail: `${localModels} ${localModels === 1 ? "model" : "models"} on this computer` }) }];
    }
    switch (runtime.state) {
      case "notInstalled": return [];
      case "ready": return [id === "github-copilot-cli"
        ? { ...row, status: "Installed", tone: "ready", usable: true, detail: "Its sign-in is checked when it first runs. If you haven’t signed in, run copilot login." }
        : { ...row, status: "Ready", tone: "ready", usable: true }];
      case "actionRequired": return [{ ...row, status: "Sign-in required", tone: "action", usable: false,
        ...(runtime.signIn === undefined ? { detail: `Sign in with ${name} itself, then check again.` } : {}) }];
      case "qualificationRequired": return [{ ...row, status: "Update needed", tone: "action", usable: false,
        detail: `Update ${name}, then check again.` }];
      case "temporarilyUnavailable": return [{ ...row, status: installing ? "Waiting" : "Couldn’t check", tone: "waiting", usable: false,
        detail: installing ? "Ready to check once the agent tools are installed." : "Check again. If it stays this way, open Settings → Agents." }];
    }
  });
  const accounts = (projection?.profiles ?? []).filter(({ state, authenticationMethod, customEndpoint }) =>
    state === "ready" && (authenticationMethod === "apiKey" || customEndpoint !== undefined));
  return [...rows, ...accounts.map(({ id, label }): AgentRow => ({ id, name: label, status: "Ready", tone: "ready", usable: true, detail: "Model account" }))];
}
