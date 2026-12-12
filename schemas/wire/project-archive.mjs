/** ADR-353/P10ARCHIVE-01: the shared project export and import wire parsers. The generated shape check is the only DTO; the client renders what the service authored. */

import wire from './project-archive.v1.validator.mjs';

/** Validate one value of the named kind and return a detached copy. */
function parse(kind, value, code) {
  if (!wire({ kind, value })) throw new Error(code);
  return structuredClone(value);
}

/** Validate the grant for a natively picked archive file, for the mode asked for. */
export function parseProjectArchiveSelection(value, mode) {
  const selection = parse('ProjectArchiveSelection', value, 'PROJECT_ARCHIVE_SELECTION_INVALID');
  if (mode !== undefined && selection.mode !== mode) throw new Error('PROJECT_ARCHIVE_SELECTION_INVALID');
  return selection;
}

/** Validate a project's export readiness: ready exactly when nothing blocks it, each blocker named once. */
export function parseProjectArchiveReadiness(value, projectId) {
  const readiness = parse('ProjectArchiveReadiness', value, 'PROJECT_ARCHIVE_READINESS_INVALID');
  if (readiness.ready !== (readiness.blockers.length === 0) || readiness.blockers.length > 6 ||
    new Set(readiness.blockers.map(({ code }) => code)).size !== readiness.blockers.length ||
    (projectId !== undefined && readiness.projectId !== projectId)) throw new Error('PROJECT_ARCHIVE_READINESS_INVALID');
  return readiness;
}

/** Validate an export receipt for the project asked about. */
export function parseProjectArchiveExportReceipt(value, projectId) {
  const receipt = parse('ProjectArchiveExportReceipt', value, 'PROJECT_ARCHIVE_EXPORT_RECEIPT_INVALID');
  if (projectId !== undefined && receipt.projectId !== projectId) throw new Error('PROJECT_ARCHIVE_EXPORT_RECEIPT_INVALID');
  return receipt;
}

/** Validate an import preview and its expiry instant. */
export function parseProjectArchiveImportPreview(value) {
  const preview = parse('ProjectArchiveImportPreview', value, 'PROJECT_ARCHIVE_IMPORT_PREVIEW_INVALID');
  if (Number.isNaN(Date.parse(preview.expiresAt)) || Number.isNaN(Date.parse(preview.exportedAt)) ||
    preview.arrival.checksTurnedOff.length > 50 || preview.arrival.agentsNeedingSetup.length > 65) throw new Error('PROJECT_ARCHIVE_IMPORT_PREVIEW_INVALID');
  return preview;
}

/** Validate an import receipt for the previewed project. */
export function parseProjectArchiveImportReceipt(value, projectId) {
  const receipt = parse('ProjectArchiveImportReceipt', value, 'PROJECT_ARCHIVE_IMPORT_RECEIPT_INVALID');
  if (projectId !== undefined && receipt.project.id !== projectId) throw new Error('PROJECT_ARCHIVE_IMPORT_RECEIPT_INVALID');
  return receipt;
}

export const projectStorageCategories = Object.freeze(["artifacts", "git", "archives", "checkouts", "archiveStore"]);

/** A storage reply must belong to exactly the project and category requested. Never carry local paths. */
export function parseProjectStorage(value, projectId, category) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "bytes,category,cleanupAfterHours,entries,partial,projectId" ||
    value.projectId !== projectId || value.category !== category || !projectStorageCategories.includes(category) ||
    typeof value.partial !== "boolean" ||
    [value.bytes, value.entries, value.cleanupAfterHours].some(n => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error("PROJECT_STORAGE_RESPONSE_INVALID");
  }
  return structuredClone(value);
}
