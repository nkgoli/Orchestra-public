/** ADR-353/P10ARCHIVE-01: the shared project export and import wire contracts. */
export type {
  ProjectArchiveSelectionView, ProjectArchiveReadinessView, ProjectArchiveBlockerView, ProjectArchiveExportReceiptView,
  ProjectArchiveImportPreviewView, ProjectArchiveImportReceiptView, ProjectArchiveProjectView, ProjectArchiveCountsView, ProjectArchiveRepositoryView,
} from './project-archive.v1.js';
import type {
  ProjectArchiveSelectionView, ProjectArchiveReadinessView, ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView,
  ProjectArchiveImportReceiptView,
} from './project-archive.v1.js';
/** Validate the grant for a natively picked archive file, for the mode asked for. */
export function parseProjectArchiveSelection(value: unknown, mode?: ProjectArchiveSelectionView["mode"]): ProjectArchiveSelectionView;
/** Validate a project's export readiness: ready exactly when nothing blocks it, each blocker named once. */
export function parseProjectArchiveReadiness(value: unknown, projectId?: string): ProjectArchiveReadinessView;
/** Validate an export receipt for the project asked about. */
export function parseProjectArchiveExportReceipt(value: unknown, projectId?: string): ProjectArchiveExportReceiptView;
/** Validate an import preview and its expiry instant. */
export function parseProjectArchiveImportPreview(value: unknown): ProjectArchiveImportPreviewView;
/** Validate an import receipt for the previewed project. */
export function parseProjectArchiveImportReceipt(value: unknown, projectId?: string): ProjectArchiveImportReceiptView;

/** On-demand, content-free measurements. Shared storage is separate from a project's logical archive bytes. */
export const projectStorageCategories: readonly ["artifacts", "git", "archives", "checkouts", "archiveStore"];
export type ProjectStorageCategory = (typeof projectStorageCategories)[number];
export interface ProjectStorageView {
  readonly projectId: string;
  readonly category: ProjectStorageCategory;
  readonly bytes: number;
  readonly entries: number;
  readonly partial: boolean;
  readonly cleanupAfterHours: number;
}
export function parseProjectStorage(value: unknown, projectId: string, category: ProjectStorageCategory): ProjectStorageView;
