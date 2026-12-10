/**
 * ADR-485: design templates. Ready-made HTML designs of linked screens for common kinds of product (a dashboard, a landing page,
 * sign-in and onboarding, a shop, a blog, a phone app with tabs and game menus), written by Orchestra in service/design-templates and
 * generated into the catalog module. A template's stylesheet uses only the design's tokens and their inks, and its screens place
 * Lucide icons by name, so any theme restyles it. A new design copies a template's screens and stylesheet on a theme; the Agent or
 * the human then makes it the product's own. Orchestra lists templates and copies the one named; it never picks one. ADR-486: some
 * templates are imported from open-source HTML templates, converted to the design's tokens; each names its source and licence, and
 * the licences travel in the catalog.
 */
import { PROJECT_DESIGN_TEMPLATE_SOURCES } from "./project-design-template-catalog.js";
export { PROJECT_DESIGN_TEMPLATE_NOTICES } from "./project-design-template-catalog.js";
import { ProjectDesignError, parseProjectDesignDocument, type ProjectDesignDevice, type ProjectDesignDocument, type ProjectDesignFont } from "./project-design.js";
import { projectDesignTheme, type ProjectDesignThemeFit } from "./project-design-themes.js";

/** ADR-486: where an imported template came from: the open-source project, its repository and its licence. */
export interface ProjectDesignTemplateOrigin {
  /** The key of the project's licence in PROJECT_DESIGN_TEMPLATE_NOTICES. */
  readonly key: string;
  readonly name: string;
  readonly url: string;
  readonly licence: string;
}

/** One template as its source holds it: what it is, its starting theme, the digest of its content, its stylesheet and its screens. */
export interface ProjectDesignTemplateSource {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly fits: readonly ProjectDesignThemeFit[];
  readonly device: ProjectDesignDevice;
  /** The catalog theme a design made from it starts on, unless another is named. */
  readonly theme: string;
  /** ADR-486: the fonts and corners the template keeps on its own starting theme, such as an imported template's display face. */
  readonly look?: { readonly font?: ProjectDesignFont; readonly headingFont?: ProjectDesignFont; readonly radius?: number };
  /** ADR-486: the open-source project an imported template came from; absent for Orchestra's own. */
  readonly source?: ProjectDesignTemplateOrigin;
  readonly digest: string;
  readonly css: string;
  readonly screens: readonly { readonly id: string; readonly title: string; readonly html: string }[];
}

/** One template as it is listed: what it is and its screens, without their markup. */
export type ProjectDesignTemplate = Omit<ProjectDesignTemplateSource, "css" | "screens"> & {
  readonly screens: readonly { readonly id: string; readonly title: string }[];
};

const SOURCES = new Map(PROJECT_DESIGN_TEMPLATE_SOURCES.map((source) => [source.id, source] as const));

/** Every template, in the order Design mode lists them. */
export const PROJECT_DESIGN_TEMPLATES: readonly ProjectDesignTemplate[] = PROJECT_DESIGN_TEMPLATE_SOURCES.map(({ css: _css, screens, ...template }) =>
  ({ ...template, screens: screens.map(({ id, title }) => ({ id, title })) }));

/** One template by its id; undefined when there is none. */
export function projectDesignTemplate(id: string): ProjectDesignTemplate | undefined {
  return PROJECT_DESIGN_TEMPLATES.find((template) => template.id === id);
}

/** The templates that suit a kind of project, or every one. */
export function projectDesignTemplates(filter: { readonly fits?: ProjectDesignThemeFit } = {}): readonly ProjectDesignTemplate[] {
  return PROJECT_DESIGN_TEMPLATES.filter(({ fits }) => filter.fits === undefined || fits.includes(filter.fits));
}

/**
 * A new design's document from a template: its screens and stylesheet on the theme named (the template's own when none is), titled
 * and summarised as given or as the template is, in the scanner's canonical form. An unknown template or theme is refused.
 */
export function projectDesignTemplateDocument(id: unknown, options: { readonly theme?: unknown; readonly title?: unknown; readonly summary?: unknown } = {}):
  ProjectDesignDocument {
  const source = typeof id === "string" ? SOURCES.get(id) : undefined;
  if (source === undefined) throw new ProjectDesignError("DESIGN_TEMPLATE_UNKNOWN", "template: a template design_templates lists, such as dashboard");
  // ADR-486: on its own theme, named or not, a template keeps its look; another theme gives its look whole.
  const own = (options.theme ?? source.theme) === source.theme ? projectDesignTheme(source.theme) : undefined;
  const tokens = own === undefined || source.look === undefined ? undefined : { ...own.tokens, ...source.look };
  return parseProjectDesignDocument({
    format: "html", title: options.title ?? source.name, summary: options.summary ?? source.summary, theme: options.theme ?? source.theme,
    ...(tokens === undefined ? {} : { tokens }), css: source.css,
    screens: source.screens.map(({ id: screen, title, html }) => ({ id: screen, title, ...(source.device === "desktop" ? {} : { device: source.device }), html })),
  });
}
