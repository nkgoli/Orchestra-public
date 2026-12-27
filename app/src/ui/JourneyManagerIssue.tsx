/** Explain a stopped Manager on Progress and offer the same explicit retry as All agents. The service owns recovery. */
import { useEffect, useRef, useState } from "react";
import type { ManagerCommunicationProjection } from "@orchestra/schemas/wire";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { isModelRequestTooLarge, REQUEST_SIZE_TITLE } from "./provider-request-size.js";

/** Say what stopped and what happens next. Only a start the service scheduled may promise another attempt. */
export function managerIssueWords(name: string, issue: ManagerCommunicationProjection): { readonly title: string; readonly detail: string } {
  if (issue.retryAt) {
    return { title: name + " couldn’t start", detail: "Your saved work is safe. Orchestra will try again at "
      + new Date(issue.retryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) + "." };
  }
  return isModelRequestTooLarge(issue.reasonCode)
    ? { title: REQUEST_SIZE_TITLE, detail: "Your saved work is still available. Retry to continue from it." }
    : { title: name + " stopped", detail: "Your saved work is safe, but the project can’t continue until " + name + " is running again." };
}

/** Send one retry per click. A late reply never updates a screen the person has left. */
export function RetryManager({ bootstrap, projectId, name, reasonCode }: {
  readonly bootstrap: ConnectionBootstrap;
  readonly projectId: string;
  readonly name: string;
  readonly reasonCode?: string | undefined;
}) {
  const [state, setState] = useState<"idle" | "sending" | "failed" | "unknown">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const retry = async () => {
    if (state === "sending") return;
    setState("sending");
    let next: typeof state = "unknown";
    try {
      const { ProjectRegistryClient } = await import("../client/project-registry.js");
      const { status } = await new ProjectRegistryClient(bootstrap).retryManager(projectId);
      next = status === "failed" ? "failed" : "idle";
    } catch { /* The request may have arrived. Report it as unconfirmed rather than sending it again. */ }
    if (mounted.current) setState(next);
  };
  return <>
    <button type="button" className="journey-overview__primary" disabled={state === "sending"} aria-busy={state === "sending"}
      onClick={() => void retry()}>{state === "sending" ? "Retrying…" : "Retry " + name}</button>
    {state === "failed" && <p role="alert">{name} still can’t run. Open All agents to check the connection or choose another model.</p>}
    {state === "unknown" && <p role="alert">The retry couldn’t be confirmed. Check {name} in All agents before trying again.</p>}
    {reasonCode && <small><code>{reasonCode}</code></small>}
  </>;
}
