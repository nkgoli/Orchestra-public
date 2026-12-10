/** ADR-315/UI-172: the shared project diagram wire parser. The generated shape check is the only DTO; the app draws what the service read. */

import projectDiagram from './project-diagram.v1.validator.mjs';

/** Validate one diagram view and return a detached copy. */
export function parseProjectDiagramView(value) {
  if (!projectDiagram(value)) throw new Error('PROJECT_DIAGRAM_INVALID');
  return structuredClone(value);
}
