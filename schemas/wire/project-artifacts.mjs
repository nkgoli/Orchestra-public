/** ADR-316 step 2 (UI-173): the shared artifact catalog wire parsers. The generated shape check is the only DTO; the Code tab renders what the service read. */

import wire from './project-artifacts.v1.validator.mjs';

/** Validate one value of the named kind and return a detached copy. */
function parse(kind, value, code) {
  if (!wire({ kind, value })) throw new Error(code);
  return structuredClone(value);
}

/** Validate a page of artifacts: unique ids, of the type asked for, and a cursor that names the page's last artifact. */
export function parseProjectArtifactList(value, type) {
  const page = parse('ProjectArtifactList', value, 'PROJECT_ARTIFACT_LIST_INVALID');
  const ids = page.artifacts.map(({ id }) => id);
  if (new Set(ids).size !== ids.length || (type !== undefined && page.artifacts.some((artifact) => artifact.type !== type)) ||
    (page.next !== undefined && page.next !== ids.at(-1))) throw new Error('PROJECT_ARTIFACT_LIST_INVALID');
  return page;
}

/**
 * Validate one artifact's content: the artifact asked for, with one kind of content and only the notes that belong to it.
 * A delivered file's path comes with its text or, for a file that is not text, a note; its media type only with its text.
 * A design's screens come with its outline, each named once (ADR-366).
 */
export function parseProjectArtifactRead(value, id) {
  const read = parse('ProjectArtifactRead', value, 'PROJECT_ARTIFACT_READ_INVALID');
  const shapes = [read.content !== undefined, read.outline !== undefined, read.note !== undefined, read.files !== undefined].filter(Boolean).length;
  if ((id !== undefined && read.artifact.id !== id) || shapes !== 1 ||
    (read.truncated !== undefined && read.content === undefined) || (read.filesOmitted !== undefined && read.files === undefined) ||
    (read.mediaType !== undefined && (read.content === undefined || read.path === undefined)) ||
    (read.path !== undefined && read.content === undefined && read.note === undefined) ||
    (read.screens !== undefined && (read.outline === undefined || !read.artifact.id.startsWith('design:') ||
      new Set(read.screens.map((screen) => screen.id)).size !== read.screens.length))) {
    throw new Error('PROJECT_ARTIFACT_READ_INVALID');
  }
  return read;
}
