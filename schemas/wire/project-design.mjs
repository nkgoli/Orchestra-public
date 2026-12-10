/** ADR-360/UI-175: the shared project design wire parser. The generated shape check is the only DTO; Design mode draws what the service read. */

import projectDesign from './project-design.v1.validator.mjs';
import projectDesignThemes from './project-design-themes.v1.validator.mjs';
import projectDesignTemplates from './project-design-templates.v1.validator.mjs';

/** Validate one design view and return a detached copy. */
export function parseProjectDesignView(value) {
  if (!projectDesign(value)) throw new Error('PROJECT_DESIGN_INVALID');
  return structuredClone(value);
}

/** ADR-484: validate the theme catalog view for one design and return a detached copy. */
export function parseProjectDesignThemesView(value) {
  if (!projectDesignThemes(value)) throw new Error('PROJECT_DESIGN_THEMES_INVALID');
  return structuredClone(value);
}

/** ADR-485: validate the design template list and return a detached copy. */
export function parseProjectDesignTemplatesView(value) {
  if (!projectDesignTemplates(value)) throw new Error('PROJECT_DESIGN_TEMPLATES_INVALID');
  return structuredClone(value);
}
