/** ADR-353/P10ARCHIVE-01: what the Recents sheet may ask of project export and import. The service decides readiness and what changes on arrival; the app renders it. The code travels through Git, so an import names the folder holding it. */
import type {
  ProjectArchiveBlockerView, ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView, ProjectArchiveReadinessView,
} from "@orchestra/schemas/wire/project-archive";

export type { ProjectArchiveBlockerView, ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView, ProjectArchiveReadinessView };

/** A native folder grant for the human's clone of the code, and the folder's name to show. */
export interface ProjectArchiveCodeFolder {
  readonly selectionId: string;
  readonly label: string;
}

/** Export and import as the human drives them; each dialog may be cancelled, which resolves undefined. */
export interface ProjectArchiveControls {
  /** What still keeps the project from leaving, as the service sees it now. */
  readiness(projectId: string): Promise<ProjectArchiveReadinessView>;
  /** Ask where to save the file, then export the project to it. */
  exportProject(project: { readonly id: string; readonly name: string }): Promise<ProjectArchiveExportReceiptView | undefined>;
  /** Ask which file to import, then have the service check it and describe what it would bring and change. */
  stageImport(): Promise<ProjectArchiveImportPreviewView | undefined>;
  /** Ask which folder holds the project's code, cloned or pulled with Git on this machine. */
  chooseCodeFolder(): Promise<ProjectArchiveCodeFolder | undefined>;
  /** Bring the previewed project in, working in the chosen folder, and open it. */
  commitImport(preview: ProjectArchiveImportPreviewView, folder: ProjectArchiveCodeFolder): Promise<void>;
  /** Forget a preview the human cancelled. */
  discardImport(importId: string): Promise<void>;
}
