/** Display native requests as inert text and expose turn and project approval controls. */
import type { DecisionTarget } from "./decision-navigation.js";
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AgentActivityEntry } from "../core/agent-activity.js";
import { ownsRequest, ReportToolWaits } from "./tool-permission-activity.js";
import { createPortal } from "react-dom";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import type { ProjectToolApproval, ProjectToolAutoApproval, ProjectToolPermission, ToolPermissionDecision } from "@orchestra/schemas/wire/tool-permissions";
import { ToolPermissionsClient } from "../client/tool-permissions.js";
import { teamAgentLabel } from "../core/subagent.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { formatCommittedInstant } from "./committed-instant.js";
import "./chat-action-flyout.css";
import "./native-tool-permission.css";

const EMPTY: readonly ProjectToolPermission[] = [];
const NO_AUTO_APPROVALS: readonly ProjectToolAutoApproval[] = [];

export default function NativeToolPermissionPrompt({ bootstrap, projectId, agents, tasks, approvalSlot, projectName, focusRequest, activityOwner }: {
  readonly activityOwner?: AgentActivityEntry;
  readonly focusRequest?: DecisionTarget | undefined;
  readonly approvalSlot?: HTMLDivElement | null;
  readonly projectName?: string | undefined;
  readonly bootstrap: ConnectionBootstrap;
  readonly projectId: string;
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly tasks?: readonly { readonly id: string; readonly title: string }[] | undefined;
}) {
  const autoScopeId = useId();
  const projectScopeId = useId();
  const client = useMemo(() => new ToolPermissionsClient(bootstrap, projectId), [bootstrap, projectId]);
  const [checked, setChecked] = useState<DecisionTarget>();
  const [supported, setSupported] = useState(true);
  const focusRef = useRef(focusRequest);
  const [allRequests, setRequests] = useState(EMPTY);
  const [allApprovals, setAutoApprovals] = useState(NO_AUTO_APPROVALS);
  const [projectGrant, setProjectApproval] = useState<ProjectToolApproval>();
  const report = useContext(ReportToolWaits);
  useLayoutEffect(() => {
    report?.(allRequests.map(({ agentId, workItemId, tool }) => ({ agentId, workItemId, tool })));
    return () => report?.([]);
  }, [report, allRequests]);

  // The agent page and Project Chat are mutually exclusive. Show only this profile's
  // live Task prompts there, keeping project-wide switches in Chat and Settings.
  const requests = activityOwner ? allRequests.filter(request => ownsRequest(activityOwner, request)) : allRequests;
  const autoApprovals = activityOwner ? allApprovals.filter(item => ownsRequest(activityOwner, item)) : allApprovals;
  const projectApproval = activityOwner ? undefined : projectGrant;
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<string>();
  const [retryPermission, setRetryPermission] = useState<string>();
  const [projectError, setProjectError] = useState<string>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  const answered = useRef(new Set<string>());
  const reload = useRef<(() => Promise<void>) | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let refreshRequested = false;
    let unavailable = false;
    const visiblePage = () => document.visibilityState !== "hidden";
    const load = async () => {
      if (running) { refreshRequested = true; return; }
      if (unavailable || controller.signal.aborted || !visiblePage()) return;
      running = true;
      refreshRequested = false;
      clearTimeout(scheduled);
      try {
        const next = await client.list(AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]));
        if (controller.signal.aborted || refreshRequested) return;
        setChecked(focusRef.current);
        unavailable = next === undefined;
        setSupported(!unavailable);
        setRefreshFailed(false);
        const grant = next?.projectApproval;
        setProjectApproval(previous => previous && grant && previous.version >= grant.version ? previous : grant);
        const visible = (next?.requests ?? EMPTY).filter(request => !answered.current.has(request.permissionId));
        setRetryPermission(id => id && visible.some(request => request.permissionId === id) ? id : undefined);
        const approvals = next?.autoApprovals ?? NO_AUTO_APPROVALS;
        setAutoApprovals(previous => previous.length === approvals.length &&
          previous.every((approval, index) => approval.permissionId === approvals[index]?.permissionId) ? previous : approvals);
        setRequests(previous => previous.length === visible.length &&
          previous.every((request, index) => request.permissionId === visible[index]?.permissionId &&
            request.agentId === visible[index]?.agentId && request.workItemId === visible[index]?.workItemId &&
            request.expiresAt === visible[index]?.expiresAt && request.autoApproveAt === visible[index]?.autoApproveAt &&
            request.approveForTurn === visible[index]?.approveForTurn) ? previous : visible);
      } catch {
        if (!controller.signal.aborted && !refreshRequested) {
          setRequests(EMPTY);
          setRefreshFailed(true);
        }
      } finally {
        running = false;
        if (!unavailable && !controller.signal.aborted && visiblePage()) {
          if (refreshRequested) void load();
          else scheduled = setTimeout(() => void load(), 2_000);
        }
      }
    };
    const visibilityChanged = () => {
      clearTimeout(scheduled);
      if (document.visibilityState === "visible") void load();
    };
    reload.current = load;
    document.addEventListener("visibilitychange", visibilityChanged);
    void load();
    return () => {
      controller.abort();
      reload.current = undefined;
      clearTimeout(scheduled);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [client]);

  // A new selection must read the permission again. Never tear down an in-flight decision.
  useEffect(() => {
    if (focusRequest === focusRef.current) return;
    focusRef.current = focusRequest;
    if (focusRequest?.kind === "permission") void reload.current?.();
  }, [focusRequest]);

  const current = focusRequest ? checked === focusRequest && !refreshFailed
    ? requests.find(item => item.permissionId === focusRequest.id && focusRequest.kind === "permission") : undefined
    : requests.find(request => request.permissionId === selected) ?? requests[0];
  const index = current === undefined ? 0 : requests.indexOf(current);
  const change = (offset: number) => {
    setError(undefined);
    setSelected(requests[(index + offset + requests.length) % requests.length]?.permissionId);
  };

  async function decide(permissionId: string, decision: ToolPermissionDecision | "stopAutoApproval"): Promise<void> {
    const controller = lifetime.current;
    if (controller === undefined || controller.signal.aborted || sending !== undefined) return;
    setSending(permissionId);
    setRetryPermission(undefined);
    let refresh = decision === "allowTurn" || decision === "stopAutoApproval";
    setError(undefined);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      const result = await (decision === "stopAutoApproval" ? client.stopAutoApproval(permissionId, signal)
        : client.decide(permissionId, decision, signal));
      if (controller.signal.aborted) return;
      if (decision === "stopAutoApproval") {
        if (result === "stale") setError("This request’s Task is no longer current.");
        setAutoApprovals(previous => previous.filter(approval => approval.permissionId !== permissionId));
        return;
      }
      // A stale authority check leaves the tool waiting. Re-read the list without resending the choice.
      if (result === "stale") {
        setRetryPermission(permissionId);
        refresh = true;
        return;
      }
      answered.current.add(permissionId);
      if (answered.current.size > 128) answered.current.delete(answered.current.values().next().value!);
      setRequests(previous => previous.filter(item => item.permissionId !== permissionId));
      if (result !== "recorded") setError("That request is no longer waiting for your decision.");
    } catch {
      if (!controller.signal.aborted) setError("Orchestra couldn’t confirm your choice. Check the current request before trying again.");
    } finally {
      if (!controller.signal.aborted) {
        setSending(undefined);
        if (refresh) void reload.current?.();
      }
    }
  }

  async function changeProjectApproval(grant: ProjectToolApproval): Promise<void> {
    const controller = lifetime.current;
    if (controller === undefined || controller.signal.aborted || sending !== undefined) return;
    if (refreshFailed) return;
    setSending("project");
    setProjectError(undefined);
    try {
      const result = await client.setProjectApproval(!grant.enabled, grant.version,
        AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
      if (controller.signal.aborted) return;
      if (result === "conflict") setProjectError("Project approval changed elsewhere. Check the latest setting before trying again.");
      else setProjectApproval(previous => previous !== undefined && previous.version > result.version ? previous : result);
    } catch {
      if (!controller.signal.aborted) setProjectError("Orchestra couldn’t confirm project approval. Check Settings → Tool approvals.");
    } finally {
      if (!controller.signal.aborted) {
        setSending(undefined);
        // Only the service knows which pending requests were eligible and have been resolved.
        void reload.current?.();
      }
    }
  }

  // Share the existing permission subscription with the composer, even between requests.
  // In history views without a composer, keep the ordinary project controls in the prompt.
  const hasToolbar = approvalSlot != null && projectApproval !== undefined;
  const missing = focusRequest?.kind === "permission" && !current ? !supported ? "Tool permissions aren’t available on this service." : refreshFailed ? "Couldn’t check this permission. Trying again…"
    : checked !== focusRequest ? "Checking permission…" : "This permission is no longer waiting for you." : undefined;
  const promptError = error ?? (hasToolbar ? undefined : projectError);
  const showPrompt = current !== undefined || autoApprovals.length > 0 || promptError !== undefined ||
    (!hasToolbar && projectApproval?.enabled);
  const task = tasks?.find(item => item.id === current?.workItemId);
  return <>
    {hasToolbar && createPortal(<ProjectApprovalControl client={client} grant={projectApproval} projectName={projectName}
      busy={sending !== undefined} saving={sending === "project"} unavailable={refreshFailed}
      error={projectError} onDismiss={() => setProjectError(undefined)}
      onChange={() => void changeProjectApproval(projectApproval)} />, approvalSlot)}
    {missing && <section className="action-flyout" role="status">{missing}</section>}
    {showPrompt && (!focusRequest || current || promptError) && <section className="action-flyout native-tool-permission" aria-label="Tool permissions">
      {!hasToolbar && projectApproval?.enabled && <div className="native-tool-permission__auto">
        <strong>Task tool auto-approval is on for this project</strong>
        <button type="button" className="action-flyout__link" disabled={sending !== undefined || refreshFailed}
          onClick={() => void changeProjectApproval(projectApproval)}>Stop project approval</button>
      </div>}
      {autoApprovals.map(approval => {
        const agentName = teamAgentLabel(agents, approval.agentId) ?? "Agent";
        const taskTitle = tasks?.find(item => item.id === approval.workItemId)?.title;
        return <div className="native-tool-permission__auto" key={approval.permissionId}>
          <div>
            <strong>Auto-approval on for {agentName}</strong>
            <div className="native-tool-permission__detail">{taskTitle ?? "Current Task turn"}</div>
          </div>
          <button type="button" className="action-flyout__link" disabled={sending !== undefined}
            aria-label={`Stop auto-approval for ${agentName}`}
            onClick={() => void decide(approval.permissionId, "stopAutoApproval")}>Stop auto-approval</button>
        </div>;
      })}
      {current === undefined ? promptError !== undefined && <div role="status">
        <span>{promptError}</span>
        <button type="button" className="action-flyout__link" onClick={() => { setError(undefined); setProjectError(undefined); }}>Dismiss</button>
      </div> : <div role="group" aria-label="Tool permission request">
        <div className="action-flyout__bar">
          <strong className="action-flyout__peek">{teamAgentLabel(agents, current.agentId) ?? "Agent"} requests permission</strong>
          {!focusRequest && requests.length > 1 && <div className="action-flyout__pager">
            <button type="button" aria-label="Previous permission request" onClick={() => change(-1)}>‹</button>
            {index + 1} of {requests.length}
            <button type="button" aria-label="Next permission request" onClick={() => change(1)}>›</button>
          </div>}
        </div>
        <span className="native-tool-permission__detail">Waiting Task · <strong>{task?.title ?? current.workItemId}</strong></span>
        <span className="native-tool-permission__detail">
          {projectGrant && (hasToolbar || activityOwner || !projectGrant.enabled) &&
            (projectGrant.enabled ? "Project approval is on for eligible requests. " : "Project approval is off. ")}
          Independent Tasks can continue.
        </span>
        <span className="native-tool-permission__detail">{current.tool}</span>
        {"details" in current && <pre className="native-tool-permission__command" dir="ltr" tabIndex={0}>{current.details}</pre>}
        {"directory" in current && current.directory !== undefined &&
          <span className="native-tool-permission__detail">Working folder <code dir="ltr">{current.directory}</code></span>}
        {"command" in current && current.command !== undefined &&
          <pre className="native-tool-permission__command" dir="ltr" tabIndex={0}><code>{current.command}</code></pre>}
        {current.permissionId === retryPermission && <p role="status">
          Orchestra couldn’t verify this Task. Your choice wasn’t applied. Check the request and try again.
        </p>}
        {promptError !== undefined && <p role="status">{promptError}</p>}
        <div className="action-flyout__actions">
          <PermissionDeadline key={current.autoApproveAt ?? current.expiresAt}
            at={current.autoApproveAt ?? current.expiresAt} automatic={current.autoApproveAt !== undefined} />
          <button type="button" disabled={sending !== undefined} onClick={() => void decide(current.permissionId, "deny")}>Deny</button>
          <button type="button" className={current.approveForTurn === true ? undefined : "action-flyout__primary"}
            disabled={sending !== undefined} onClick={() => void decide(current.permissionId, "allow")}>Allow once</button>
          {current.approveForTurn === true && <button type="button" className="action-flyout__primary" disabled={sending !== undefined}
            aria-describedby={autoScopeId}
            onClick={() => void decide(current.permissionId, "allowTurn")}>Allow this turn</button>}
        </div>
        {current.approveForTurn === true && <span id={autoScopeId} className="native-tool-permission__detail">
          <strong>Allow this turn</strong> covers this agent’s tool requests for the rest of this Task turn.
        </span>}
        {!hasToolbar && current.approveForTurn === true && projectApproval?.enabled === false &&
          <div className="native-tool-permission__project">
            <span id={projectScopeId} className="native-tool-permission__detail">
              Automatically approve eligible tool requests for all agents across Tasks, even after a restart, until you turn it off.
            </span>
            <button type="button" className="action-flyout__link" aria-describedby={projectScopeId}
              disabled={sending !== undefined || refreshFailed} onClick={() => void changeProjectApproval(projectApproval)}>Approve for this project</button>
          </div>}
      </div>}
    </section>}
  </>;
}

/** Only this label ticks. The service owns both the deadline and any decision,
 * including when the window is hidden or the local clock disagrees. */
function PermissionDeadline({ at, automatic }: { readonly at: string; readonly automatic: boolean }) {
  const deadline = Date.parse(at);
  const label = useMemo(() => formatCommittedInstant(at), [at]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const time = Date.now();
      setNow(time);
      if (time < deadline) timer = window.setTimeout(tick, Math.min(1_000, deadline - time));
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [deadline]);
  const remaining = Math.ceil((deadline - now) / 1_000);
  return <time className="native-tool-permission__detail native-tool-permission__expiry" dateTime={at}>
    {automatic ? "Auto-approves at " : "Expires "}{label}
    <span role="timer" aria-live="off"> · {remaining > 0
      ? `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")} left`
      : "Checking status…"}</span>
  </time>;
}

/** Load on disclosure only. The tool request poll must never infer, enable or overwrite takeover consent. */
function ManagerTakeoverControl({ client }: { readonly client: ToolPermissionsClient }) {
  const description = useId();
  const [setting, setSetting] = useState<ProjectToolApproval | "loading" | "unavailable">("loading");
  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string>();
  const lifetime = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setSetting("loading");
    setSaving(false);
    void client.managerTakeover(AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)])).then(value => {
      if (!controller.signal.aborted) setSetting(value);
    }).catch(() => {
      if (!controller.signal.aborted) setSetting("unavailable");
    });
    return () => controller.abort();
  }, [client, refresh]);

  /** Never infer a successful change from a click, a version conflict or an interrupted request. */
  async function change() {
    const controller = lifetime.current;
    if (typeof setting === "string" || saving || !controller || controller.signal.aborted) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const result = await client.setManagerTakeover(!setting.enabled, setting.version,
        AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
      if (controller.signal.aborted) return;
      if (result === "conflict") {
        setNotice("Takeover changed elsewhere. Check the latest setting before trying again.");
        setRefresh(value => value + 1);
      } else setSetting(result);
    } catch {
      if (!controller.signal.aborted) {
        setNotice("Orchestra couldn’t confirm your change. Check the latest setting before trying again.");
        setRefresh(value => value + 1);
      }
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return <div className="chat-approval__takeover">
    {typeof setting === "string" ? <div role="status">
      <strong>Automatic Manager takeover</strong>
      {setting === "loading" ? " · Checking…" : <p>Couldn’t load this setting.{" "}
        <button type="button" onClick={() => setRefresh(value => value + 1)}>Try again</button></p>}
    </div> : <button type="button" role="switch" aria-checked={setting.enabled} aria-disabled={saving}
      className="chat-approval__switch" aria-describedby={description} onClick={() => void change()}>
      Automatic Manager takeover
      <span aria-hidden="true">{saving ? "Saving…" : setting.enabled ? "On" : "Off"}</span>
    </button>}
    <p id={description}>Approve takeover requests when their timer expires. If a subagent runs out of provider quota,
      the Manager can take over immediately using a different account. This uses the Manager’s model quota. Turn it off anytime.</p>
    {notice && <p role="status">{notice}</p>}
  </div>;
}

/** Only the switch changes permission. Opening the disclosure never grants access. */
function ProjectApprovalControl({ client, grant, projectName, busy, saving, unavailable, error, onChange, onDismiss }: {
  readonly onDismiss: () => void;
  readonly unavailable: boolean;
  readonly error: string | undefined;
  readonly client: ToolPermissionsClient;
  readonly grant: ProjectToolApproval;
  readonly projectName: string | undefined;
  readonly busy: boolean;
  readonly saving: boolean;
  readonly onChange: () => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const state = saving ? "Saving…" : unavailable ? "Checking…" : grant.enabled ? "On" : "Off";
  return <div className="chat-approval" ref={root}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}
    onKeyDown={event => {
      if (open && event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
    <button ref={trigger} className="chat-approval__trigger" type="button" data-enabled={!unavailable && grant.enabled}
      aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`Approve for me, project approval ${state.toLowerCase()}`}
      title={error ?? `Project tool approval · ${state}`} onClick={() => setOpen(value => !value)}>
      {saving || unavailable ? <FactoryIcon name="clock" size={16} />
        : grant.enabled && <FactoryIcon name="check" size={16} />}
      <span>Approve for me</span><FactoryIcon name="chevronDown" size={16} />
    </button>
    {open && <div className="chat-approval__panel" id={id} role="group" aria-label="Project approvals" tabIndex={-1}>
      <button type="button" role="switch" aria-checked={grant.enabled} aria-disabled={busy || unavailable}
        aria-describedby={id + "-scope"} className="chat-approval__switch"
        onClick={() => { if (!busy && !unavailable) onChange(); }}>
        Approve for this project
        <span aria-hidden="true">{state}</span>
      </button>
      <p id={id + "-scope"}>Automatically approve eligible tool requests from every Task agent in <strong>{projectName ?? "this project"}</strong>,
        including pending requests. This stays on across restarts.</p>
      <p>Release approvals stay with you.</p>
      {unavailable ? <p role="status">Reconnecting to check the latest setting…</p> : error && <p role="status">{error}</p>}
      <ManagerTakeoverControl client={client} />
    </div>}
    {!open && error && <div className="chat-approval__notice" role="status">
      <span>{error}</span>
      <button type="button" onClick={() => { onDismiss(); trigger.current?.focus(); }}
        aria-label="Dismiss project approval notice"><FactoryIcon name="x" size={16} /></button>
    </div>}
  </div>;
}
