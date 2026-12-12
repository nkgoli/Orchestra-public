/** Team setup presents each saved profile and the status of its exact runtime binding. */
import { useEffect, useId, useRef, useState } from "react";
import type { AgentActivityEntry } from "../core/agent-activity.js";
import type { AutonomousCodingAgentReadiness } from "../core/coding-agent-readiness.js";
import type { CodingAgentRuntimeKind } from "../core/project-registry.js";
import { agentRoleLabel, TEAM_ROLE_LABELS } from "../core/project-team.js";
import { AgentFace, FactoryIcon, runtimeModelLabel, type WorkspaceAgent } from "./FactoryWorkspaceShared.js";
import { teamAgentStatus } from "./agent-status-presentation.js";
import { agentRuntimeReadiness, runtimeDisplayName, runtimeReadinessReason } from "./runtime-readiness-labels.js";
import "./team-profile-row.css";

/** Saved bindings remain identifiable before the provider supplies its display name. */
const PROVIDER_NAMES: Record<CodingAgentRuntimeKind, string> = {
  "codex-cli": "Codex", "claude-code-cli": "Claude Code", "github-copilot-cli": "GitHub Copilot",
  "muse-code-cli": "Muse Code", "gemini-cli": "Gemini CLI", "qwen-code-cli": "Qwen Code",
  "grok-build-cli": "Grok Build", "openrouter-api": "OpenRouter", "custom-api": "Custom API",
  "nvidia-kimi-api": "NVIDIA Kimi", "ollama-local": "Ollama",
};

interface ProfileCommands {
  readonly onEdit: () => void;
  readonly onRemove?: () => void;
  readonly onMakeAgent?: () => void;
}

export function AgentCard({ agent, modelLabel, activity, readiness, runtimeUnavailable = false, allowPausedConfiguration = false, onConnect, ...commands }: ProfileCommands & {
  readonly agent: WorkspaceAgent;
  readonly modelLabel?: string;
  readonly activity?: AgentActivityEntry;
  readonly readiness?: AutonomousCodingAgentReadiness;
  readonly runtimeUnavailable?: boolean;
  readonly allowPausedConfiguration?: boolean;
  readonly onConnect: () => void;
}) {
  const observation = readiness === undefined ? undefined : agentRuntimeReadiness(agent, [readiness]);
  const { status, label } = teamAgentStatus(agent, activity, runtimeUnavailable, observation);
  // ADR-499: a subagent profile's role, given by the human, shows beside its name.
  const teamRole = agent.teamRole === undefined ? undefined : TEAM_ROLE_LABELS[agent.teamRole];
  const role = teamRole === undefined ? agentRoleLabel(agent.role) : `${agentRoleLabel(agent.role)}, ${teamRole}`;
  const reason = observation !== undefined && status.startsWith("runtime") ? runtimeReadinessReason(observation) : undefined;
  const provider = agent.runtimeKind === undefined ? undefined : observation === undefined ? PROVIDER_NAMES[agent.runtimeKind] : runtimeDisplayName(observation.displayName);
  // Custom model bindings are opaque IDs; only the account projection supplies their human-readable name.
  const model = modelLabel ?? (agent.runtimeKind === "custom-api" ? undefined : runtimeModelLabel(agent.configuredModel));
  const metadata = provider === undefined ? undefined : [provider, model].filter(Boolean).join(" · ");
  const connectDisabled = runtimeUnavailable && !allowPausedConfiguration;
  return (
    <article className="team-profile-row" aria-label={`${role}, ${agent.name}`}>
      <div className="team-profile-row__layout">
        <AgentFace agent={agent} />
        <div className="team-profile-row__identity">
          <h3><strong>{agent.name}</strong>{teamRole !== undefined && <span className="team-profile-row__team-role">{teamRole}</span>}</h3>
          {metadata && <span className="team-profile-row__model">{metadata}</span>}
        </div>
        <span className="team-profile-row__status" data-status={status} title={reason}>{label}</span>
        <button type="button" className="team-profile-row__connect" onClick={onConnect} disabled={connectDisabled}
          title={connectDisabled ? "Resume the project to use agent runtimes" : undefined}>
          {agent.runtimeKind === undefined ? "Connect" : "Change runtime"}
        </button>
        <ProfileActions key={agent.id} name={agent.name} {...commands} />
      </div>
    </article>
  );
}

/** Secondary buttons disclose in the row, so they can be reached even at the edge of a scrolling roster. */
function ProfileActions({ name, onEdit, onMakeAgent, onRemove }: ProfileCommands & { readonly name: string }) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const choose = (command: () => void) => { close(); command(); };
  return (
    <div className="team-profile-row__actions" ref={container} onKeyDown={(event) => {
      if (open && event.key === "Escape") { event.stopPropagation(); close(); }
    }}>
      <button ref={trigger} type="button" data-profile-actions className="team-profile-row__more" aria-label={`Actions for ${name}`}
        title={`Actions for ${name}`} aria-controls={open ? id : undefined} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      {open && <div id={id} className="team-profile-row__commands" role="group" aria-label={`Profile actions for ${name}`}>
        <button type="button" aria-label={`Edit ${name}`} onClick={() => choose(onEdit)}><FactoryIcon name="pencil" />Edit</button>
        {onMakeAgent && <button type="button" onClick={() => choose(onMakeAgent)}><FactoryIcon name="user" />Make Agent</button>}
        {onRemove && <button type="button" data-danger="true" aria-label={`Remove ${name}`} onClick={() => choose(onRemove)}><FactoryIcon name="trash" />Remove</button>}
      </div>}
    </div>
  );
}
