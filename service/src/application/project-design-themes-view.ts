/**
 * ADR-484: the design theme catalog as it reads outside the service: in Design mode's Themes, for one design, and in the Agent's
 * design_themes. The service filters the catalog and resolves a design's suggestions; it never ranks or picks a theme.
 */
import type { ProjectDesignThemeEntry, ProjectDesignThemesView } from "@orchestra/schemas/wire";
import { PROJECT_DESIGN_THEMES, PROJECT_DESIGN_THEME_COLORS, PROJECT_DESIGN_THEME_FITS, PROJECT_DESIGN_THEME_MOODS, PROJECT_DESIGN_THEME_UPSTREAMS,
  projectDesignTheme, projectDesignThemes, type ProjectDesignTheme, type ProjectDesignThemeFilter, type ProjectDesignState } from "../domain/index.js";

type DesignWithDocument = ProjectDesignState & { readonly document: NonNullable<ProjectDesignState["document"]> };

/** How many themes one design_themes reply lists at most, so the Agent narrows its filters rather than reading the whole catalog. */
export const MANAGER_DESIGN_THEMES_LIMIT = 20;

/** One catalog theme as the wire carries it; its upstream id stays in the catalog's notices. */
export function projectDesignThemeEntry(theme: ProjectDesignTheme): ProjectDesignThemeEntry {
  const { upstream: _upstream, ...entry } = theme;
  return JSON.parse(JSON.stringify(entry)) as ProjectDesignThemeEntry;
}

/** Design mode's Themes for one design at its latest revision: its suggestions with why, the matching themes, its theme and the filters' values. */
export function projectDesignThemesView(state: DesignWithDocument, filter: ProjectDesignThemeFilter): ProjectDesignThemesView {
  const { document } = state;
  const suggestions = (document.themeSuggestions ?? []).flatMap(({ theme, reason }) => {
    const known = projectDesignTheme(theme);
    return known === undefined ? [] : [{ theme: projectDesignThemeEntry(known), reason }];
  });
  const started = document.theme === undefined ? undefined : projectDesignTheme(document.theme);
  return {
    design: state.name, revision: state.version, ...(started === undefined ? {} : { theme: projectDesignThemeEntry(started) }), suggestions,
    themes: projectDesignThemes(filter).map(projectDesignThemeEntry), total: PROJECT_DESIGN_THEMES.length,
    filters: { moods: [...PROJECT_DESIGN_THEME_MOODS], fits: [...PROJECT_DESIGN_THEME_FITS], colors: [...PROJECT_DESIGN_THEME_COLORS] },
    sources: [...PROJECT_DESIGN_THEME_UPSTREAMS],
  };
}

/** The Agent's design_themes reply: the matching themes, at most twenty, with how many matched and what each filter takes. */
export function managerDesignThemes(filter: ProjectDesignThemeFilter) {
  const matched = projectDesignThemes(filter);
  const themes = matched.slice(0, MANAGER_DESIGN_THEMES_LIMIT).map(projectDesignThemeEntry);
  return {
    themes, matched: matched.length, total: PROJECT_DESIGN_THEMES.length,
    filters: { mode: ["light", "dark"], mood: [...PROJECT_DESIGN_THEME_MOODS], fits: [...PROJECT_DESIGN_THEME_FITS], color: [...PROJECT_DESIGN_THEME_COLORS] },
    guidance: matched.length > themes.length
      ? `${matched.length} themes match; the first ${themes.length} are listed. Add mode, mood, fits or color to see the rest.`
      : "Keep any chosen look. In One shot and Guided select a fitting default for missing choices without prompting. Otherwise suggest three fitting themes with design_theme_write, your first choice first, then ask_human which to keep.",
    sources: [...PROJECT_DESIGN_THEME_UPSTREAMS],
  };
}
