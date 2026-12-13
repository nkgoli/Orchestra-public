/** Display projected agent activity and distinguish current-attempt working files from submitted output. */

import { useEffect, useState } from "react";
import type { AgentActivityEntry } from "../core/agent-activity.js";
import type { ProjectDeliverySummaryProjection } from "../core/delivery-summary.js";
import { AgentStatusAvatar } from "./AgentStatusAvatar.js";
import { displayOutputPath } from "./DeliveredFilesCard.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { permissionTool } from "./tool-permission-activity.js";
import { activityStatusLabel } from "./agent-status-presentation.js";

/** P10UXFIX-01: the docked rail's strip shows this many faces; the rest are a count that opens the rail. */
const COMPACT_AGENT_FACES = 6;

/** Render agent status and an output disclosure, preferring attempt-scoped working files over an older delivery summary. */
export default function FactoryLiveAgents({
  agents,
  activeAgentId,
  deliverySummary,
  projectSuspended = false,
  compact = false,
  onShowAll,
  onSelectAgent,
  onOpenFile,
}: {
  readonly agents: readonly AgentActivityEntry[];
  readonly activeAgentId?: string;
  readonly deliverySummary?: ProjectDeliverySummaryProjection;
  readonly projectSuspended?: boolean;
  /** P10UXFIX-01: the docked rail shows faces only, each describing itself on hover and focus. */
  readonly compact?: boolean;
  /** Opens the rail to show every agent, from the docked strip's count. */
  readonly onShowAll?: () => void;
  readonly onSelectAgent: (agentId: string) => void;
  readonly onOpenFile?: (path: string, agentAttemptId?: string) => void;
}) {
  const [expandedAgentId, setExpandedAgentId] = useState<string>();
  const shown = compact ? agents.slice(0, COMPACT_AGENT_FACES) : agents;
  const hidden = agents.length - shown.length;
  const outputRevision = deliverySummary?.files.join("\0");
  const workingAttemptRevision = agents
    .map((entry) =>
      `${entry.agent.id}:${entry.workingOutput?.agentAttemptId ?? entry.control?.agentAttemptId ?? ""}`
    )
    .join("\0");

  useEffect(() => {
    setExpandedAgentId(undefined);
  }, [deliverySummary?.agentId, outputRevision, workingAttemptRevision]);

  const [folded, setFolded] = useState(false);
  return (
    <section className="factory-rail__agents" aria-labelledby="live-agents-title">
      <h2 id="live-agents-title">
        <button type="button" aria-expanded={!folded} aria-controls="workspace-agent-list" onClick={() => setFolded(!folded)}>
          Agents <span aria-hidden="true">{agents.length}</span><FactoryIcon name="chevronDown" size={14} />
        </button>
      </h2>
      <ul id="workspace-agent-list" hidden={!compact && folded}>
        {shown.map((entry) => {
          const waiting = entry.tasks.some(permissionTool);
          const label = projectSuspended
            ? "Paused"
            : waiting ? "Waiting for approval" : activityStatusLabel(entry);
          const workingOutput = entry.workingOutput;
          const activeAttemptId = workingOutput?.agentAttemptId ??
            entry.control?.agentAttemptId;
          const hasWorkingOutput = activeAttemptId !== undefined;
          const inDevelopment = hasWorkingOutput && !projectSuspended;
          const ownsDelivery = deliverySummary?.agentId === entry.agent.id;
          const files = hasWorkingOutput
            ? [...new Set(workingOutput?.files ?? [])]
            : ownsDelivery
            ? [...new Set(deliverySummary?.files ?? [])]
            : [];
          const fileCount = hasWorkingOutput
            ? workingOutput?.fileCount ?? 0
            : ownsDelivery
            ? deliverySummary?.fileCount ?? 0
            : 0;
          const canDisclose = hasWorkingOutput || ownsDelivery;
          const expanded = expandedAgentId === entry.agent.id;
          const disclosureId = `agent-output-${entry.agent.id.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
          return (
            <li className="factory-rail__agent" key={entry.agent.id}>
              <div className="factory-rail__agent-row">
                <button
                  className="factory-rail__agent-select"
                  type="button"
                  aria-current={
                    activeAgentId === entry.agent.id ? "page" : undefined
                  }
                  aria-label={`${entry.agent.name}, ${label}`}
                  {...(compact ? { "data-tip": `${entry.agent.name} · ${label}` } : { title: label })}
                  onClick={() => onSelectAgent(entry.agent.id)}
                >
                  <AgentStatusAvatar
                    agent={entry.agent}
                    status={waiting ? "attention" : entry.status}
                    unavailable={projectSuspended}
                  />
                  <span className="factory-rail__agent-copy">
                    <strong>{entry.agent.name}</strong>
                    {(projectSuspended || waiting || (entry.status !== "ready" && entry.status !== "idle")) &&
                      <small data-state={projectSuspended ? "paused" : waiting ? "attention" : entry.status}>{label}</small>}
                  </span>
                </button>
                {canDisclose && (
                  <button
                    type="button"
                    className="factory-rail__agent-files-toggle"
                    aria-label={`${expanded ? "Hide" : "Show"} output files for ${entry.agent.name}`}
                    aria-expanded={expanded}
                    aria-controls={disclosureId}
                    onClick={() =>
                      setExpandedAgentId(expanded ? undefined : entry.agent.id)
                    }
                  >
                    <span aria-hidden="true">&gt;</span>
                  </button>
                )}
              </div>
              {canDisclose && expanded && (
                <div
                  id={disclosureId}
                  className="factory-rail__agent-files"
                  aria-label={`Output files for ${entry.agent.name}`}
                >
                  {hasWorkingOutput && (
                    <div className="factory-rail__agent-files-state" role="status">
                      {inDevelopment && <span className="factory-rail__agent-files-spinner" aria-hidden="true" />}
                      <small>{projectSuspended ? "Paused" : "In development"}</small>
                    </div>
                  )}
                  {files.length === 0 ? (
                    <p>
                      {projectSuspended && hasWorkingOutput
                        ? "Output updates are paused."
                        : inDevelopment
                        ? "Watching the managed output folder for the first file."
                        : "No submitted output files yet."}
                    </p>
                  ) : (
                    <>
                      {!hasWorkingOutput && <small>Submitted output</small>}
                      <ul>
                        {files.map((path) => (
                          <li key={path}>
                            <button
                              type="button"
                              title={path}
                              aria-label={`Open ${displayOutputPath(path)}`}
                              disabled={onOpenFile === undefined}
                              onClick={() => onOpenFile?.(
                                path,
                                hasWorkingOutput ? activeAttemptId : undefined,
                              )}
                            >
                              <FactoryIcon name="file" size={13} />
                              <code>{displayOutputPath(path)}</code>
                            </button>
                          </li>
                        ))}
                      </ul>
                      {fileCount > files.length && (
                        <small>
                          Showing {files.length} of {fileCount}
                          files.
                        </small>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          );
        })}
        {hidden > 0 && onShowAll !== undefined && (
          <li className="factory-rail__agent">
            <button type="button" className="factory-rail__agents-more" aria-label={`Show all ${agents.length} agents`}
              data-tip={`${hidden} more ${hidden === 1 ? "agent" : "agents"}`} onClick={onShowAll}>
              +{hidden}
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
