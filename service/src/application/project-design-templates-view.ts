/**
 * ADR-485: the design templates as they read outside the service: in Design mode's New design and in the Agent's design_templates.
 * The service lists them and copies the one named; it never picks one.
 */
import type { ProjectDesignTemplateEntry, ProjectDesignTemplatesView } from "@orchestra/schemas/wire";
import { projectDesignTemplates, projectDesignTheme, type ProjectDesignTemplate, type ProjectDesignThemeFit } from "../domain/index.js";

/**
 * One template as the wire carries it: what it is, its kinds of project, device, starting theme with its name, and screens. ADR-486: an
 * imported template also names the project it was adapted from and its licence; its look stays with the catalog.
 */
export function projectDesignTemplateEntry({ digest: _digest, look: _look, source, ...template }: ProjectDesignTemplate): ProjectDesignTemplateEntry {
  return JSON.parse(JSON.stringify({ ...template, themeName: projectDesignTheme(template.theme)?.name ?? template.theme,
    ...(source === undefined ? {} : { source: { name: source.name, url: source.url, licence: source.licence } }) })) as ProjectDesignTemplateEntry;
}

/** Design mode's list of templates, in their order. */
export function projectDesignTemplatesView(): ProjectDesignTemplatesView {
  return { templates: projectDesignTemplates().map(projectDesignTemplateEntry) };
}

/**
 * The Agent's design_templates reply: the templates that suit the kind of project asked for, or every one. ADR-393: the human session
 * reads them as facts and forwards a request to start a design to project coordination.
 */
export function managerDesignTemplates(fits: ProjectDesignThemeFit | undefined, sessionKind?: string) {
  const templates = projectDesignTemplates(fits === undefined ? {} : { fits }).map(projectDesignTemplateEntry);
  return {
    templates,
    guidance: sessionKind === "human"
      ? "Project coordination starts designs from templates; when the human asks for one, forward it with forward_to_project."
      : templates.length === 0
        ? "No template suits that kind of project; design its screens with design_write."
        : "When one fits the product, start its design with design_from_template, then make every screen the product's own: its words, data, "
          + "pictures and screens. Otherwise design the screens with design_write.",
  };
}
