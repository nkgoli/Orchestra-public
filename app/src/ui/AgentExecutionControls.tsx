/** ADR-383/UI-120: human execution controls remain available when no provider turn exists. ADR-408: Project Chat shows the Agent's on its progress line. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { AgentExecutionControl } from "@orchestra/schemas/wire/agent-execution-control";
import { AgentExecutionControlClient, type AgentExecutionControlClientPort } from "../client/agent-execution-control.js";
import "./agent-execution-controls.css";

/** One agent's execution hold as the service reports it, and the human's commands on it. */
export interface AgentExecutionHold {
  /** The hold as last read; absent until a read succeeds. */
  readonly control: AgentExecutionControl | undefined;
  /** A Pause or Resume is on its way. */
  readonly pending: boolean;
  /** The last read or command failed. */
  readonly failure: boolean;
  /** Pause, pause again while pausing, or resume, as the hold's state allows. */
  readonly change: () => Promise<void>;
  /** Read the hold again after a failed read. */
  readonly retry: () => void;
}

/** Read one agent's hold, keep it current while shown and send the human's Pause and Resume. Without a connection or an agent, nothing loads. */
export function useAgentExecutionControl({ bootstrap, projectId, agentId, client: supplied }: {
  readonly bootstrap: ConnectionBootstrap | undefined; readonly projectId: string | undefined; readonly agentId: string | undefined;
  readonly client?: AgentExecutionControlClientPort | undefined;
}): AgentExecutionHold {
  const client = useMemo(() => supplied ?? (bootstrap === undefined ? undefined : new AgentExecutionControlClient(bootstrap)), [bootstrap, supplied]);
  const generation = useRef(0);
  const [control, setControl] = useState<AgentExecutionControl>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const current = ++generation.current;
    setControl(undefined); setFailure(false); setPending(false);
    if (client !== undefined && projectId !== undefined && agentId !== undefined) {
      void client.load(projectId, agentId, abort.signal).then(value => { if (current === generation.current && !abort.signal.aborted) setControl(value); }, () => { if (!abort.signal.aborted) setFailure(true); });
    }
    return () => { ++generation.current; abort.abort(); };
  }, [client, projectId, agentId]);
  useEffect(() => {
    if (control === undefined || pending || client === undefined || projectId === undefined || agentId === undefined) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (document.visibilityState !== "hidden") {
        try {
          const next = await client.load(projectId, agentId, abort.signal);
          if (!abort.signal.aborted) { setControl(previous => previous !== undefined && previous.version > next.version ? previous : next); setFailure(false); }
        } catch { if (!abort.signal.aborted) setFailure(true); }
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void poll(), control.state === "pausing" ? 1000 : 5000);
    };
    timer = setTimeout(() => void poll(), control.state === "pausing" ? 1000 : 5000);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [client, projectId, agentId, control, pending]);
  const change = async () => {
    if (control === undefined || pending || client === undefined || projectId === undefined || agentId === undefined) return;
    const current = generation.current;
    setPending(true); setFailure(false);
    try {
      const next = await client.change(projectId, agentId, { action: control.state === "pausing" ? "pause" : control.paused ? "resume" : "pause", expectedVersion: control.version, idempotencyKey: crypto.randomUUID() });
      if (current === generation.current) setControl(next);
    } catch {
      if (current !== generation.current) return;
      setFailure(true);
      // A lost acknowledgement can follow a committed hold. Read it before offering another command.
      await client.load(projectId, agentId).then(value => { if (current === generation.current) setControl(value); }, () => undefined);
    } finally { if (current === generation.current) setPending(false); }
  };
  const retry = () => {
    if (client === undefined || projectId === undefined || agentId === undefined) return;
    const current = generation.current;
    void client.load(projectId, agentId).then(value => { if (current === generation.current) { setControl(value); setFailure(false); } }, () => { if (current === generation.current) setFailure(true); });
  };
  return { control, pending, failure, change, retry };
}

export function AgentExecutionControls({ bootstrap, projectId, agentId, name, profile = false, client }: {
  readonly bootstrap: ConnectionBootstrap; readonly projectId: string; readonly agentId: string; readonly name: string;
  readonly profile?: boolean; readonly client?: AgentExecutionControlClientPort;
}) {
  const { control, pending, failure, change, retry } = useAgentExecutionControl({ bootstrap, projectId, agentId, client });
  return <span className="agent-execution-controls">
    {control !== undefined && <button type="button" disabled={pending || control.heldByProfile === true}
      aria-label={`${control.state === "pausing" ? "Retry pause" : control.paused ? "Resume" : "Pause"} ${name}`}
      title={profile ? "Pause or resume every Task using this subagent profile" : "Pause or resume this Agent's execution"}
      onClick={() => void change()}>
      {pending ? control.paused ? "Resuming…" : "Pausing…" : control.state === "pausing" ? "Retry pause" : control.paused ? "Resume" : "Pause"}
    </button>}
    {control?.paused && <span role="status">{control.heldByProfile ? "Profile paused" : control.state === "pausing" ? "Stopping current execution" : "Paused"}</span>}
    {failure && <span role="alert">Execution controls could not be updated.
      {control === undefined && <button type="button" onClick={retry}>Retry controls</button>}
    </span>}
  </span>;
}
