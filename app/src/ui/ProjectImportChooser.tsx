/**
 * ADR-491: File → Import…, the rail's Import and the opening screen's Import… ask what is being imported. A project file (ADR-353)
 * is a whole project with its history; its import runs here and opens it paused. A definition (ADR-027) is configuration only; it
 * opens the definition review, and the import opens ready like a new project. Without native file dialogs, Import… opens the
 * review.
 */

import { useId, useState, type ReactNode } from "react";
import type { ProjectArchiveControls } from "../core/project-archive.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import { useProjectArchive } from "./ProjectArchiveFlow.js";
import { SelectionSheet } from "./SelectionSheet.js";

/** The workspace's Import…: a project file through its archive controls, a definition through its review; known projects open. */
export function useWorkspaceImport(commands: { readonly projectArchive?: ProjectArchiveControls | undefined; readonly selectProject: (projectId: string) => void },
  openDefinition: () => void, projects: readonly { readonly id: string }[]) {
  return useProjectImport({ projectArchive: commands.projectArchive, openDefinition, onOpenProject: commands.selectProject,
    knownProject: (projectId) => projects.some(({ id }) => id === projectId) });
}

/** The chooser's open action and its sheet, which the caller renders. */
export function useProjectImport({ projectArchive, openDefinition, onOpenProject, knownProject }: {
  /** ADR-353: present when this shell has native file dialogs. */
  readonly projectArchive: ProjectArchiveControls | undefined;
  /** Opens the definition review. */
  readonly openDefinition: () => void;
  /** Opens a project this machine already has, when the chosen file names it. */
  readonly onOpenProject: (projectId: string) => void;
  readonly knownProject: (projectId: string) => boolean;
}): { readonly open: () => void; readonly opened: boolean; readonly chooser: ReactNode } {
  const [opened, setOpened] = useState(false);
  const close = (): void => setOpened(false);
  return {
    open: () => { if (projectArchive === undefined) openDefinition(); else setOpened(true); },
    opened,
    chooser: opened && projectArchive !== undefined
      ? <ProjectImportChooser projectArchive={projectArchive} onClose={close}
        onDefinition={() => { close(); openDefinition(); }}
        onOpenProject={(projectId) => { close(); onOpenProject(projectId); }} knownProject={knownProject} />
      : null,
  };
}

function ProjectImportChooser({ projectArchive, onClose, onDefinition, onOpenProject, knownProject }: {
  readonly projectArchive: ProjectArchiveControls;
  readonly onClose: () => void;
  readonly onDefinition: () => void;
  readonly onOpenProject: (projectId: string) => void;
  readonly knownProject: (projectId: string) => boolean;
}) {
  const archive = useProjectArchive(projectArchive, { onOpenProject, knownProject, onImported: onClose });
  const fileLabel = useId();
  const fileHelp = useId();
  const definitionLabel = useId();
  const definitionHelp = useId();
  /** A file being read or imported keeps the sheet; anything staged is discarded on the way out. */
  const close = (): void => { if (archive.isBusy()) return; archive.dismiss(); onClose(); };
  return <SelectionSheet className="factory-import-chooser" title="Import a project" closeLabel="Close import"
    onClose={close} closeDisabled={archive.busy}>
    {archive.importPanel ?? <div className="factory-import-chooser__choices" role="group" aria-label="What to import">
      <button type="button" className="factory-import-chooser__choice" data-sheet-autofocus=""
        aria-labelledby={fileLabel} aria-describedby={fileHelp} onClick={archive.startImport}>
        <FactoryIcon name="import" size={18} />
        <span>
          <strong id={fileLabel}>Project file…</strong>
          <small id={fileHelp}>A whole project exported from Orchestra, with its chat, Tasks and plan. Its code comes from your
            Git clone. It opens paused.</small>
        </span>
      </button>
      <button type="button" className="factory-import-chooser__choice" aria-labelledby={definitionLabel}
        aria-describedby={definitionHelp} onClick={onDefinition}>
        <FactoryIcon name="file" size={18} />
        <span>
          <strong id={definitionLabel}>Definition…</strong>
          <small id={definitionHelp}>A project&apos;s name and settings, without history. It opens ready, like a new project.</small>
        </span>
      </button>
    </div>}
  </SelectionSheet>;
}
