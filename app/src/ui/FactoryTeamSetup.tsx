/** Configure the project's lead and subagent profiles using the service's saved team. */
import { useEffect, useRef, useState } from "react";
import { FactoryIcon, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { AgentCard } from "./TeamProfileRow.js";
import { SelectionSheet } from "./SelectionSheet.js";
import type { AgentActivityEntry } from "../core/agent-activity.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import {
  agentRuntimeReadiness,
  runtimeCannotRun,
  runtimeDiscoveryState,
  runtimeDisplayName,
  runtimeReadinessReason,
  runtimeReadinessStatus,
} from "./runtime-readiness-labels.js";
import "./team-setup.css";

export interface FactoryTeamSetupProps {
  readonly manager: WorkspaceAgent | undefined;
  readonly consultants: readonly WorkspaceAgent[];
  readonly workspaceLaunched: boolean;
  readonly projectSuspended?: boolean;
  readonly teamStatus: string;
  readonly activity?: readonly AgentActivityEntry[];
  /** P10UXFIX-01: the service's runtime readiness observations, so each card says whether its agent can run. */
  readonly readiness?: readonly AutonomousCodingAgentReadiness[];
  /** Opens Settings → Agents, where runtimes are refreshed and connected. */
  readonly onOpenAgentSettings?: () => void;
  readonly modelLabel?: (agent: WorkspaceAgent) => string | undefined;
  readonly onAddManager: () => void;
  readonly onAddConsultant: () => void;
  readonly onConnect: (agent: WorkspaceAgent) => void;
  readonly onEditManager: (agent: WorkspaceAgent) => void;
  readonly onEditConsultant: (agent: WorkspaceAgent) => void;
  readonly onRemove: (agent: WorkspaceAgent) => void;
  readonly onMakeManager: (agent: WorkspaceAgent) => void;
  readonly onLaunch: (manager: WorkspaceAgent) => void;
}

/** All actions target the current binding. Opening a disclosure never changes the team. */
export function FactoryTeamSetup({
  manager, consultants, workspaceLaunched, projectSuspended = false, teamStatus, activity, readiness = [],
  onOpenAgentSettings, modelLabel, onAddManager, onAddConsultant, onConnect, onEditManager,
  onEditConsultant, onRemove, onMakeManager, onLaunch,
}: FactoryTeamSetupProps) {
  const [removingId, setRemovingId] = useState<string>();
  const addProfile = useRef<HTMLButtonElement>(null);
  const removedProfile = useRef<string | undefined>(undefined);
  const removing = consultants.find(({ id }) => id === removingId);
  useEffect(() => {
    if (removingId && !removing) setRemovingId(undefined);
    if (removedProfile.current && !consultants.some(({ id }) => id === removedProfile.current)) {
      removedProfile.current = undefined;
      addProfile.current?.focus();
    }
  }, [consultants, removing, removingId]);
  return (
    <section className="factory-setup team-setup" aria-labelledby="team-setup-title">
      <div className="team-setup__content">
        <header className="team-setup__header">
          <h1 id="team-setup-title">Project team</h1>
          <div className="team-setup__tools">
            {onOpenAgentSettings && <button className="team-setup__button" type="button" onClick={onOpenAgentSettings}>
              <FactoryIcon name="settings" />Provider settings
            </button>}
            <button type="button" className="team-setup__button team-setup__button--primary"
              disabled={manager === undefined} onClick={() => { if (manager) onLaunch(manager); }}>
              {workspaceLaunched ? "Return to workspace" : "Launch workspace"}<FactoryIcon name="arrowRight" />
            </button>
          </div>
        </header>
        {teamStatus && <p className="team-setup__message" role="status">{teamStatus}</p>}
        {projectSuspended ? (
          <p className="team-setup__message" role="status">
            <strong>Project paused.</strong> Resume the project to use agent runtimes.
          </p>
        ) : (
          <TeamReadinessNotice agents={manager ? [manager, ...consultants] : consultants} readiness={readiness} />
        )}

        <section className="team-setup__lead" aria-labelledby="team-lead-heading">
          <div className="team-setup__section-header">
            <div>
              <h2 id="team-lead-heading">Project lead</h2>
              <p>Your Agent assigns Tasks and reviews results.</p>
            </div>
            {!manager && <button type="button" className="team-setup__button" onClick={onAddManager} aria-label="Add Agent">
              <FactoryIcon name="plus" />Add Agent
            </button>}
          </div>
          {manager ? (
            <AgentCard agent={manager} modelLabel={modelLabel?.(manager)}
              activity={activity?.find(({ agent }) => agent.id === manager.id)}
              readiness={agentRuntimeReadiness(manager, readiness)} runtimeUnavailable={projectSuspended}
              onConnect={() => onConnect(manager)} onEdit={() => onEditManager(manager)} />
          ) : (
            <div className="team-setup__empty"><strong>No Agent yet</strong><p>Add an Agent to launch the workspace.</p></div>
          )}
        </section>

        <section className="team-setup__profiles" aria-labelledby="team-profiles-heading">
          <div className="team-setup__section-header">
            <h2 id="team-profiles-heading">Subagent profiles</h2>
            <button ref={addProfile} type="button" className="team-setup__button" aria-label="Add subagent profile" onClick={onAddConsultant}>
              <FactoryIcon name="plus" />Add profile
            </button>
          </div>
          {consultants.length === 0 ? (
            <div className="team-setup__empty"><strong>No subagent profiles yet</strong>
              <p>The Agent uses its own profile for Tasks until you add another.</p>
            </div>
          ) : (
            <ul className="team-setup__roster" aria-label="Subagent profiles">
              {consultants.map((agent) => <li key={agent.id}>
                <AgentCard agent={{ ...agent, role: "Subagent profile" }} modelLabel={modelLabel?.(agent)}
                  activity={activity?.find((entry) => entry.agent.id === agent.id)}
                  readiness={agentRuntimeReadiness(agent, readiness)} runtimeUnavailable={projectSuspended}
                  onConnect={() => onConnect(agent)} onEdit={() => onEditConsultant(agent)}
                  onRemove={() => setRemovingId(agent.id)} onMakeAgent={() => onMakeManager(agent)} />
              </li>)}
            </ul>
          )}
        </section>
        {removing && <SelectionSheet title={`Remove ${removing.name}?`} description="Its runtime, model and instructions are removed from this project."
          className="team-setup__confirm" onClose={() => setRemovingId(undefined)}>
          <div className="team-setup__tools">
            <button data-sheet-autofocus type="button" className="team-setup__button" onClick={() => setRemovingId(undefined)}>Cancel</button>
            <button type="button" className="team-setup__button team-setup__button--danger" onClick={() => {
              removedProfile.current = removing.id;
              setRemovingId(undefined);
              onRemove(removing);
            }}>Remove</button>
          </div>
        </SelectionSheet>}
      </div>
    </section>
  );
}

/** Show confirmed provider problems together. A provider checked on demand needs no intervention. */
function TeamReadinessNotice({ agents, readiness }: {
  readonly agents: readonly WorkspaceAgent[];
  readonly readiness: readonly AutonomousCodingAgentReadiness[];
}) {
  const affected = new Map<string, { observation: AutonomousCodingAgentReadiness; names: string[] }>();
  for (const agent of agents) {
    const observation = agentRuntimeReadiness(agent, readiness);
    if (!observation || !runtimeCannotRun(observation)) continue;
    const discovery = runtimeDiscoveryState(observation);
    if (discovery === "notChecked" || discovery === "checking") continue;
    const key = `${observation.runtimeKind}:${observation.executionBackendId ?? "acp-runtime"}`;
    const entry = affected.get(key) ?? { observation, names: [] };
    entry.names.push(agent.name);
    affected.set(key, entry);
  }
  if (!affected.size) return null;
  const entries = [...affected.values()];
  return <details className="team-setup__notice">
    <summary>
      <FactoryIcon name="activity" />
      <span><strong>Provider issues</strong><span className="team-setup__issue-summary">{
        entries.map(({ observation }) => <span key={`${observation.runtimeKind}/${observation.executionBackendId ?? "acp-runtime"}`}>
          {runtimeDisplayName(observation.displayName)} · {runtimeReadinessStatus(observation)}
        </span>)
      }</span></span>
      <FactoryIcon name="chevronDown" />
    </summary>
    <ul aria-label="Provider issues">
      {entries.map(({ observation, names }) => <li key={`${observation.runtimeKind}/${observation.executionBackendId ?? "acp-runtime"}`}>
        <strong>{runtimeDisplayName(observation.displayName)} · {names.join(", ")}</strong>
        <span>{runtimeReadinessReason(observation)}</span>
      </li>)}
    </ul>
  </details>;
}
