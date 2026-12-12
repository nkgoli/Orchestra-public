/** ADR-353/P10ARCHIVE-01: export a settled project to a file, or import one after a checked preview, from the Recents sheet. The code travels through Git: export says what to push, import works in the human's clone. */

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type {
  ProjectArchiveBlockerView, ProjectArchiveCodeFolder, ProjectArchiveControls, ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView,
} from "../core/project-archive.js";

interface NamedProject {
  readonly id: string;
  readonly name: string;
}

type ArchiveFlow =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" | "exporting"; readonly project: NamedProject }
  | { readonly kind: "blocked"; readonly project: NamedProject; readonly blockers: readonly ProjectArchiveBlockerView[] }
  | { readonly kind: "exported"; readonly project: NamedProject; readonly receipt: ProjectArchiveExportReceiptView }
  | { readonly kind: "exportFailed"; readonly project: NamedProject; readonly message: string }
  | { readonly kind: "staging" }
  /** A folder problem keeps the preview, so the human can pull or choose another folder and confirm again. */
  | { readonly kind: "preview"; readonly preview: ProjectArchiveImportPreviewView; readonly folder?: ProjectArchiveCodeFolder; readonly problem?: string }
  | { readonly kind: "choosing" | "importing"; readonly preview: ProjectArchiveImportPreviewView; readonly folder?: ProjectArchiveCodeFolder }
  | { readonly kind: "importFailed"; readonly message: string };

const BUSY = ["checking", "exporting", "staging", "choosing", "importing"];

/** One export or import at a time: its panel, the busy guard and the actions that start each. */
export function useProjectArchive(controls: ProjectArchiveControls | undefined, options: {
  /** Open a project this machine already has, when an imported file names it. */
  readonly onOpenProject: (projectId: string) => void;
  readonly knownProject: (projectId: string) => boolean;
  /** The imported project is open; the sheet can close. */
  readonly onImported?: () => void;
}): {
  readonly busy: boolean;
  readonly isBusy: () => boolean;
  readonly startExport: (project: NamedProject) => void;
  readonly startImport: () => void;
  /** The export panel for one card, or null. */
  readonly exportPanel: (projectId: string) => ReactNode;
  readonly importPanel: ReactNode;
  /** Forget whatever is shown; a staged preview is discarded. */
  readonly dismiss: () => void;
} {
  const [flow, setFlow] = useState<ArchiveFlow>({ kind: "idle" });
  const flowRef = useRef(flow);
  const mounted = useRef(true);
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const current = flowRef.current;
      if (current.kind === "preview" || current.kind === "choosing") {
        void controlsRef.current?.discardImport(current.preview.importId).catch(() => undefined);
      }
    };
  }, []);

  /** Move to the next state unless the sheet has gone away. */
  const show = (next: ArchiveFlow): void => { flowRef.current = next; if (mounted.current) setFlow(next); };
  const busy = BUSY.includes(flow.kind);
  const isBusy = (): boolean => BUSY.includes(flowRef.current.kind);

  /** Discard a staged preview without waiting; the service also forgets it when it expires. */
  const discardStaged = (): void => {
    const current = flowRef.current;
    if (current.kind === "preview") void controls?.discardImport(current.preview.importId).catch(() => undefined);
  };

  const startExport = (project: NamedProject): void => {
    if (controls === undefined || isBusy()) return;
    discardStaged();
    show({ kind: "checking", project });
    void (async () => {
      try {
        const readiness = await controls.readiness(project.id);
        if (!mounted.current) return;
        if (!readiness.ready) { show({ kind: "blocked", project, blockers: readiness.blockers }); return; }
        show({ kind: "exporting", project });
        const receipt = await controls.exportProject(project);
        show(receipt === undefined ? { kind: "idle" } : { kind: "exported", project, receipt });
      } catch (error: unknown) {
        const code = error instanceof Error ? error.message : "";
        if (code === "PROJECT_ARCHIVE_NOT_READY") {
          // Something started while the dialog was open: show what, as the service sees it now.
          const readiness = await controls.readiness(project.id).catch(() => undefined);
          if (readiness !== undefined && !readiness.ready) { show({ kind: "blocked", project, blockers: readiness.blockers }); return; }
        }
        show({ kind: "exportFailed", project, message: exportFailure(code) });
      }
    })();
  };

  const startImport = (): void => {
    if (controls === undefined || isBusy()) return;
    discardStaged();
    show({ kind: "staging" });
    void (async () => {
      try {
        const preview = await controls.stageImport();
        if (!mounted.current && preview !== undefined) {
          await controls.discardImport(preview.importId).catch(() => undefined);
          return;
        }
        show(preview === undefined ? { kind: "idle" } : { kind: "preview", preview });
      } catch (error: unknown) {
        show({ kind: "importFailed", message: importFailure(error instanceof Error ? error.message : "") });
      }
    })();
  };

  const chooseFolder = (): void => {
    const current = flowRef.current;
    if (controls === undefined || current.kind !== "preview") return;
    const { preview, folder } = current;
    show({ kind: "choosing", preview, ...(folder === undefined ? {} : { folder }) });
    void (async () => {
      try {
        const chosen = await controls.chooseCodeFolder();
        const next = chosen ?? folder;
        show({ kind: "preview", preview, ...(next === undefined ? {} : { folder: next }) });
      } catch {
        show({ kind: "preview", preview, problem: "Orchestra can't use that folder. Choose a folder of your own that holds the clone." });
      }
    })();
  };

  const confirmImport = (): void => {
    const current = flowRef.current;
    if (controls === undefined || current.kind !== "preview" || current.folder === undefined) return;
    const { preview, folder } = current;
    show({ kind: "importing", preview, folder });
    void (async () => {
      try {
        await controls.commitImport(preview, folder);
        show({ kind: "idle" });
        if (mounted.current) options.onImported?.();
      } catch (error: unknown) {
        const code = error instanceof Error ? error.message : "";
        const problem = folderProblem(code, preview);
        // The same folder can be pulled and confirmed again; only a grant that is no longer valid must be chosen anew.
        const keep = code !== "PROJECT_WORKSPACE_SELECTION_INVALID" && code !== "PROJECT_ARCHIVE_REQUEST_INVALID";
        show(problem === undefined ? { kind: "importFailed", message: importFailure(code) }
          : { kind: "preview", preview, problem, ...(keep ? { folder } : {}) });
      }
    })();
  };

  const close = (): void => { if (!isBusy()) { discardStaged(); show({ kind: "idle" }); } };

  return {
    busy,
    isBusy,
    startExport,
    startImport,
    exportPanel: (projectId) => "project" in flow && flow.project.id === projectId
      ? <ExportPanel flow={flow} onRetry={() => startExport(flow.project)} onClose={close} /> : null,
    importPanel: flow.kind === "staging" || flow.kind === "preview" || flow.kind === "choosing" || flow.kind === "importing" || flow.kind === "importFailed"
      ? <ImportPanel flow={flow} onChooseFolder={chooseFolder} onConfirm={confirmImport} onCancel={close} onRetry={startImport}
        onOpenProject={(projectId) => { close(); options.onOpenProject(projectId); }} knownProject={options.knownProject} /> : null,
    dismiss: close,
  };
}

function ExportPanel({ flow, onRetry, onClose }: {
  readonly flow: Extract<ArchiveFlow, { readonly project: NamedProject }>;
  readonly onRetry: () => void;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  const name = flow.project.name;
  return <section className="factory-recents__archive" role="group" aria-labelledby={titleId} aria-busy={flow.kind === "checking" || flow.kind === "exporting"}>
    {flow.kind === "checking" && <p id={titleId} role="status">Checking whether {name} can be exported…</p>}
    {flow.kind === "exporting" && <p id={titleId} role="status">Exporting {name}…</p>}
    {flow.kind === "blocked" && <>
      <h3 id={titleId}>{name} can't be exported yet</h3>
      <p>A project leaves only when nothing in it is running or open, so it arrives exactly as it was.</p>
      <ul className="factory-recents__archive-list">
        {flow.blockers.map((blocker) => <li key={blocker.code}>{blockerText(blocker)}</li>)}
      </ul>
      <footer><button type="button" onClick={onClose}>Close</button><button type="button" onClick={onRetry}>Check again</button></footer>
    </>}
    {flow.kind === "exported" && <>
      <h3 id={titleId}>Exported {name}</h3>
      <p role="status">Saved as <strong>{flow.receipt.fileLabel}</strong> ({formatBytes(flow.receipt.bytes)}): {countsText(flow.receipt.counts)}.</p>
      <p>The file doesn't hold the code. Push branch <strong>{flow.receipt.repository.branch}</strong> (commit{" "}
        <code title={flow.receipt.repository.commit}>{shortCommit(flow.receipt.repository.commit)}</code>) to your Git remote, then on the other machine
        clone it and import this file.</p>
      <footer><button type="button" onClick={onClose} data-sheet-autofocus="">Done</button></footer>
    </>}
    {flow.kind === "exportFailed" && <>
      <h3 id={titleId}>{name} wasn't exported</h3>
      <p role="alert">{flow.message}</p>
      <footer><button type="button" onClick={onClose}>Close</button><button type="button" onClick={onRetry}>Try again</button></footer>
    </>}
  </section>;
}

function ImportPanel({ flow, onChooseFolder, onConfirm, onCancel, onRetry, onOpenProject, knownProject }: {
  readonly flow: Extract<ArchiveFlow, { readonly kind: "staging" | "preview" | "choosing" | "importing" | "importFailed" }>;
  readonly onChooseFolder: () => void;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onOpenProject: (projectId: string) => void;
  readonly knownProject: (projectId: string) => boolean;
}) {
  const titleId = useId();
  if (flow.kind === "staging") {
    return <section className="factory-recents__archive" role="group" aria-labelledby={titleId} aria-busy="true">
      <p id={titleId} role="status">Checking the project file…</p>
    </section>;
  }
  if (flow.kind === "importFailed") {
    return <section className="factory-recents__archive" role="group" aria-labelledby={titleId}>
      <h3 id={titleId}>The project wasn't imported</h3>
      <p role="alert">{flow.message}</p>
      <footer><button type="button" onClick={onCancel}>Close</button><button type="button" onClick={onRetry}>Choose a file</button></footer>
    </section>;
  }
  const { preview, folder } = flow;
  const working = flow.kind === "choosing" || flow.kind === "importing";
  const { arrival, counts, repository } = preview;
  return <section className="factory-recents__archive" role="group" aria-labelledby={titleId} aria-busy={working}>
    <h3 id={titleId}>Import {preview.project.name}?</h3>
    <p>Exported {formatInstant(preview.exportedAt)}. It brings {countsText(counts)}.</p>
    {preview.blocked === "PROJECT_ARCHIVE_PROJECT_KNOWN" ? <>
      <p role="status">This project is already on this machine, so it can't be imported again.</p>
      <footer>
        <button type="button" onClick={onCancel}>Close</button>
        {knownProject(preview.project.id) && <button type="button" onClick={() => onOpenProject(preview.project.id)}>Open it</button>}
      </footer>
    </> : <>
      <p>What changes when it arrives:</p>
      <ul className="factory-recents__archive-list">
        <li>Every Task in it was finished or cancelled when it was exported; nothing arrives running.</li>
        {arrival.checksTurnedOff.length > 0 && <li>Checks are turned off: {arrival.checksTurnedOff.join(", ")}. Turn them back on in the project's settings when you trust them on this machine.</li>}
        {arrival.githubDisconnected !== undefined && <li>GitHub is disconnected from {arrival.githubDisconnected}. Connect it again here to push.</li>}
        {arrival.agentsNeedingSetup.length > 0 && <li>{arrival.agentsNeedingSetup.length === 1 ? "This agent needs" : "These agents need"} a runtime chosen on this machine: {arrival.agentsNeedingSetup.map(agentText).join(", ")}.</li>}
      </ul>
      <div className="factory-recents__archive-code">
        <p>Its code comes from Git, not this file. Clone or pull the repository on this machine so branch <strong>{repository.branch}</strong> has
          commit <code title={repository.commit}>{shortCommit(repository.commit)}</code>, then choose that folder. The project works in it.</p>
        {folder !== undefined && <p role="status">Code folder: <strong>{folder.label}</strong></p>}
        {flow.kind === "preview" && flow.problem !== undefined && <p role="alert">{flow.problem}</p>}
      </div>
      {flow.kind === "importing" && <p role="status">Importing {preview.project.name}…</p>}
      <footer>
        <button type="button" onClick={onCancel} disabled={working}>Cancel</button>
        <button type="button" onClick={onChooseFolder} disabled={working}>{folder === undefined ? "Choose the code folder" : "Choose another folder"}</button>
        <button type="button" className="is-primary" onClick={onConfirm} disabled={working || folder === undefined}>Import</button>
      </footer>
    </>}
  </section>;
}

/** Each blocker with what to do about it. */
function blockerText({ code, count }: ProjectArchiveBlockerView): string {
  switch (code) {
    case "PROJECT_ARCHIVE_WORK_RUNNING":
      return `${count === undefined ? "Work is" : plural(count, "Task is", "Tasks are")} running. Wait for it to finish, or stop it.`;
    case "PROJECT_ARCHIVE_AGENT_TURN_RUNNING":
      return "The Agent is working. Wait for it to finish.";
    case "PROJECT_ARCHIVE_AGENT_COMMANDS_QUEUED":
      return "Messages are waiting for the Agent. Let it read them first.";
    case "PROJECT_ARCHIVE_TASKS_OPEN":
      return `${count === undefined ? "Some Tasks are" : plural(count, "Task is", "Tasks are")} still open. Finish or cancel them first.`;
    case "PROJECT_ARCHIVE_UNCOMMITTED_CHANGES":
      return "The project folder has changes that aren't committed. Commit them, so Git can carry them, or discard them.";
    case "PROJECT_ARCHIVE_FOLDER_UNAVAILABLE":
      return "The project folder can't be read. Check that it's still there.";
  }
}

function exportFailure(code: string): string {
  if (code === "PROJECT_ARCHIVE_PROJECT_CHANGED") return "The project changed while it was being exported. Try again.";
  if (code.startsWith("PROJECT_ARCHIVE_SELECTION_")) return "Orchestra can't save there. Choose a folder of your own on this computer.";
  return "Orchestra could not export the project. Try again.";
}

/** A refusal about the chosen folder, which the human can fix by pulling or choosing another folder. */
function folderProblem(code: string, preview: ProjectArchiveImportPreviewView): string | undefined {
  const { branch, commit } = preview.repository;
  switch (code) {
    case "PROJECT_GIT_ARCHIVE_NOT_GIT": return "That folder isn't a Git repository. Choose the folder you cloned the code into.";
    case "PROJECT_GIT_ARCHIVE_BRANCH_MISSING": return `That folder has no branch ${branch}. Check it out there, then choose the folder again.`;
    case "PROJECT_GIT_ARCHIVE_COMMIT_MISSING": return `Branch ${branch} in that folder doesn't have commit ${shortCommit(commit)} yet. Pull the latest changes, then import again.`;
    case "PROJECT_GIT_ARCHIVE_HISTORY_UNSUPPORTED": return "That clone is shallow or borrows its history. Clone the whole repository, then choose it.";
    case "PROJECT_GIT_ARCHIVE_FOLDER_UNUSABLE": return "Orchestra can't use that folder. Choose a folder of your own that holds the clone.";
    case "PROJECT_ARCHIVE_FOLDER_IN_USE": return "Another project already works in that folder. Clone the code into a new folder for this one.";
    case "PROJECT_WORKSPACE_SELECTION_INVALID":
    case "PROJECT_ARCHIVE_REQUEST_INVALID": return "Choose the code folder again.";
    default: return undefined;
  }
}

function importFailure(code: string): string {
  if (code === "PROJECT_ARCHIVE_IMPORT_EXPIRED") return "This preview has expired. Choose the file again.";
  if (code === "PROJECT_ARCHIVE_PROJECT_KNOWN") return "This project is already on this machine.";
  if (code === "PROJECT_ARCHIVE_FORMAT_UNSUPPORTED" || code === "PROJECT_ARCHIVE_KIND_UNSUPPORTED") {
    return "This file isn't an Orchestra project this version can open.";
  }
  if (/_TOO_LARGE$/u.test(code)) return "This project file is larger than Orchestra can import.";
  if (code === "PROJECT_ARCHIVE_PROJECT_INVALID") return "This project file's project or team can't be used on this machine.";
  if (code.startsWith("PROJECT_ARCHIVE_SELECTION_")) return "Orchestra can't open that file. Choose an .orchestra-project file of your own on this computer.";
  if (/^PROJECT_(?:GIT_)?ARCHIVE_/u.test(code) && code !== "PROJECT_ARCHIVE_REFUSED" && code !== "PROJECT_ARCHIVE_UNAVAILABLE" && code !== "PROJECT_ARCHIVE_BUSY") {
    return "This file is damaged, or was changed after it was exported.";
  }
  return "Orchestra could not import the project file. Try again.";
}

function agentText(agent: ProjectArchiveImportPreviewView["arrival"]["agentsNeedingSetup"][number]): string {
  const detail = [agent.runtimeKind, agent.model].filter((part): part is string => part !== undefined);
  return detail.length === 0 ? agent.name : `${agent.name} (${detail.join(", ")})`;
}

function countsText(counts: ProjectArchiveExportReceiptView["counts"]): string {
  return [plural(counts.tasks, "Task", "Tasks"), plural(counts.events, "history record", "history records"),
    plural(counts.measurements, "usage measurement", "usage measurements"), plural(counts.files, "file", "files")].join(", ");
}

/** The abbreviated commit Git itself shows; the full one is in the title. */
function shortCommit(commit: string): string {
  return commit.slice(0, 7);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} bytes`;
  if (bytes < 1_024 ** 2) return `${(bytes / 1_024).toFixed(1)} KiB`;
  if (bytes < 1_024 ** 3) return `${(bytes / 1_024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1_024 ** 3).toFixed(1)} GiB`;
}

function formatInstant(value: string): string {
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? "earlier" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(instant);
}
