/** Present explicit workspace navigation and resume controls using caller-supplied availability and in-flight state. */
import type { ReactNode } from "react";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import type { WorkFlow } from "./flow-steps.js";
import { WorkspaceViewTabs, type WorkspaceView } from "./WorkspaceViewTabs.js";

/**
 * UI-105/159/160/161: workspace controls delegate intent to their existing ports. ADR-409: the project's views are pill tabs
 * after its name, and the actions are icons whose descriptions show on hover and focus.
 */
export default function WorkspaceToolbar({ projectName, onOverview, panelOpen, workOpen, usageOpen,
  available, onTeam, onBrowser, onWork, onUsage, onPhone, onTogglePanel, view, onViewChange, onOpenMap, onOpenDesign,
  onProgress, onOpenPlan, flow, planWaiting, planContinuing, projectSuspended = false, projectResuming = false, onResumeProject, actions = true, children }: {
  readonly projectName: string;
  readonly onOverview?: () => void;
  readonly panelOpen: boolean;
  readonly workOpen: boolean;
  readonly usageOpen?: boolean;
  readonly available: boolean;
  readonly onTeam: () => void;
  readonly onBrowser: () => void;
  readonly onWork: () => void;
  readonly onUsage?: () => void;
  /** ADR-368: opens the sheet that pairs a phone with this project's chat. */
  readonly onPhone?: () => void;
  readonly onTogglePanel: () => void;
  /** ADR-409: the view on show (none on team setup), and how Chat and Code open; the steps open through their handlers. */
  readonly view?: WorkspaceView | "progress" | undefined;
  readonly onViewChange?: (view: "chat" | "code") => void;
  readonly onOpenMap?: () => void;
  readonly onOpenDesign?: () => void;
  readonly onProgress?: (() => void) | undefined;
  readonly onOpenPlan?: () => void;
  /** ADR-405: where each step stands, as the service projects it. */
  readonly flow?: WorkFlow | undefined;
  /** ADR-311: set when the project has a plan; how many things wait on the human. */
  readonly planWaiting?: number | undefined;
  readonly planContinuing?: boolean | undefined;
  readonly projectSuspended?: boolean;
  readonly projectResuming?: boolean;
  readonly onResumeProject?: () => void;
  /** ADR-409: false on team setup, whose bar carries the name and the views only. */
  readonly actions?: boolean;
  readonly children?: ReactNode;
}) {
  return <header className="workspace-toolbar" aria-label="Workspace controls">
    <div className="workspace-toolbar__breadcrumb">
      <FactoryIcon name="folder" size={14} />
      {onOverview && actions ? <button className="workspace-toolbar__overview" type="button" onClick={onOverview}
        aria-haspopup="dialog" aria-label={"Project overview for " + projectName} title="Project health, knowledge, releases and workflows">
        <span>{projectName}</span><span className="workspace-toolbar__overview-label">Overview</span><FactoryIcon name="chevronDown" size={13} />
      </button> : <span title={projectName}>{projectName}</span>}
      {projectSuspended && onResumeProject !== undefined && <button type="button"
        className="workspace-toolbar__resume" onClick={() => onResumeProject()}
        disabled={projectResuming} aria-busy={projectResuming}
        aria-label={projectResuming ? "Resuming project" : "Resume project"}>
        <FactoryIcon name="play" size={12} />
        <span>{projectResuming ? "Resuming…" : "Resume"}</span>
      </button>}
    </div>
    {onViewChange !== undefined && <WorkspaceViewTabs view={view} onProgress={actions ? onProgress : undefined} onViewChange={onViewChange} onOpenMap={onOpenMap}
      onOpenDesign={onOpenDesign} onOpenPlan={onOpenPlan} agentReady={available} flow={flow} planWaiting={planWaiting} planContinuing={planContinuing} />}
    {actions && <div className="workspace-toolbar__actions">
      <button type="button" onClick={onTeam} aria-label="Open team setup" data-tip="Team setup: the agents and their models">
        <FactoryIcon name="users" size={16} />
      </button>
      <button type="button" onClick={onBrowser} disabled={!available} aria-label="New browser tab" data-tip="New browser tab">
        <FactoryIcon name="globe" size={16} />
      </button>
      {/* UI-120/163, ADR-401: Memory inspection lives under View; routine workspace controls stay here. */}
      <button type="button" onClick={onWork} disabled={!available} aria-label="Open Work" data-tip="Work: the Tasks and how they stand"
        aria-pressed={workOpen}>
        <FactoryIcon name="folder" size={16} />
      </button>
      {onUsage !== undefined && <button type="button" onClick={onUsage} disabled={!available}
        aria-label="Open usage dashboard" data-tip="Usage: tokens and spend" aria-pressed={usageOpen}>
        <FactoryIcon name="activity" size={16} />
      </button>}
      {onPhone !== undefined && <button type="button" onClick={onPhone}
        aria-label="Use on phone" data-tip="Use on phone: pair a phone with this chat">
        <FactoryIcon name="phone" size={16} />
      </button>}
      <button type="button" onClick={onTogglePanel} disabled={!available} aria-label={panelOpen ? "Hide right panel" : "Show right panel"}
        data-tip={panelOpen ? "Hide the right panel" : "Show the right panel"} aria-expanded={panelOpen}>
        <FactoryIcon name="panelRight" size={16} />
      </button>
      {children}
    </div>}
  </header>;
}
