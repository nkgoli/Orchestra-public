/** Navigate to a folder’s project through commands, keeping labels and failures scoped to the selected project. */

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ProjectSummary } from "../core/project-summary.js";
import type { ProjectCockpitCommands } from "./ProjectCockpit.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { projectFolderFailureReason } from "../core/project-registry.js";
import type { ProjectCreationProgress as ProjectCreationProgressValue } from "../core/project-creation-progress.js";
import { ProjectCreationProgress } from "./ProjectCreationProgress.js";
import "./project-folder-selector.css";

/** UI-106/159: folder navigation changes the selected project, never its binding. */
export default function ProjectFolderSelector({ projectId, projects, commands }: {
  readonly projectId: string;
  readonly projects: readonly ProjectSummary[];
  readonly commands: Partial<Pick<ProjectCockpitCommands, "openProjectFolder" | "readProjectFolder" | "selectProject">>;
}) {
  const [label, setLabel] = useState<{ readonly projectId: string; readonly value: string }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [progress, setProgress] = useState<ProjectCreationProgressValue | null>();
  const menu = useRef<HTMLDetailsElement>(null);
  const generation = useRef(0);
  const labelId = useId();
  const folder = busy ? "Opening folder…" : label?.projectId === projectId ? label.value : "Project folder";
  // A click on an unfocusable surface need not move focus out of the disclosure.
  useEffect(() => {
    const dismissOutside = (event: PointerEvent) => {
      const details = menu.current;
      if (details?.open && event.target instanceof Node && !details.contains(event.target)) details.open = false;
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    void commands.readProjectFolder?.(projectId, abort.signal).then(folder => {
      if (!abort.signal.aborted) setLabel({ projectId, value: folder.label });
    }).catch(() => undefined);
    return () => abort.abort();
  }, [projectId, commands.readProjectFolder]);
  // A layout effect, so the generation is current before the shown selector can be clicked; a passive effect still
  // pending at the click would count the click's own folder as stale, drop its progress and leave it busy.
  useLayoutEffect(() => { generation.current += 1; return () => { generation.current += 1; }; }, [projectId]);
  /** Open the native folder/project flow and apply failures only while the originating project generation remains current. */
  const choose = async () => {
    if (busy || commands.openProjectFolder === undefined) return;
    const current = generation.current;
    menu.current?.removeAttribute("open"); setBusy(true); setFailure(undefined); setProgress(undefined);
    // ADR-178/328: a new folder project reports its setup stages here while it is prepared.
    try { await commands.openProjectFolder((next) => { if (generation.current === current) setProgress(next); }); }
    catch (error) {
      if (generation.current === current) setFailure(projectFolderFailureReason(error)
        ?? "Couldn’t open the folder. Your current project is unchanged. Try choosing the folder again.");
    }
    finally { if (generation.current === current) { setBusy(false); setProgress(undefined); } }
  };
  return <div className="project-folder-selector">
    <details ref={menu} onBlur={event => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }} onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
      <summary aria-label="Project folder" aria-describedby={labelId} title={folder} aria-busy={busy}>
        <FactoryIcon name="folder" size={16} />
        <span id={labelId} className="project-folder-selector__label">{folder}</span>
        <FactoryIcon name="chevronDown" size={14} />
      </summary>
      <div className="project-folder-selector__menu">
        {label?.projectId === projectId && <strong className="project-folder-selector__current">{label.value}</strong>}
        <button type="button" disabled={busy || commands.openProjectFolder === undefined} onClick={() => void choose()}>Choose folder…</button>
        {projects.filter(project => project.id !== projectId).slice(0, 10).map(project =>
          <button type="button" key={project.id} disabled={busy || commands.selectProject === undefined} onClick={() => {
            menu.current?.removeAttribute("open"); commands.selectProject?.(project.id);
          }}>{project.name}</button>)}
        <p>Each folder opens its own project and conversation.</p>
      </div>
    </details>
    {busy && progress !== undefined && <ProjectCreationProgress progress={progress} />}
    {failure !== undefined && <p role="alert">{failure}</p>}
  </div>;
}
