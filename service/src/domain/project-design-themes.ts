/**
 * ADR-484: the design theme catalog. About seventy open-source themes, from daisyUI and tweakcn, in light and dark, converted to a
 * design's tokens by scripts/generate-design-themes.mjs. Each says what it is like (its mood), the kinds of project it suits, the
 * colour family of its primary and how round its corners are, with the text contrast measured when it was made. The Agent browses
 * the catalog and suggests three themes for a design; the human picks one, applies another or adjusts the look. Orchestra filters
 * the catalog and resolves a theme's tokens; it never chooses a theme for anyone.
 */
import { PROJECT_DESIGN_THEME_ENTRIES, PROJECT_DESIGN_THEME_FITS, PROJECT_DESIGN_THEME_MOODS } from "./project-design-theme-catalog.js";
import type { ProjectDesignTokens } from "./project-design.js";

export { PROJECT_DESIGN_THEME_FITS, PROJECT_DESIGN_THEME_MOODS, PROJECT_DESIGN_THEME_NOTICES, PROJECT_DESIGN_THEME_UPSTREAMS } from "./project-design-theme-catalog.js";

export const PROJECT_DESIGN_THEME_MODES = ["light", "dark"] as const;
/** The colour family of a theme's primary, by its OKLCH hue; gray when it has little colour. */
export const PROJECT_DESIGN_THEME_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"] as const;
export const PROJECT_DESIGN_THEME_CORNERS = ["square", "soft", "round"] as const;
export const PROJECT_DESIGN_THEME_SOURCES = ["daisyui", "tweakcn"] as const;
/** At most this many themes a design suggests, and the longest reason one gives. */
export const PROJECT_DESIGN_THEME_LIMITS = { suggestions: 3, reason: 120 } as const;

export type ProjectDesignThemeMode = typeof PROJECT_DESIGN_THEME_MODES[number];
export type ProjectDesignThemeMood = typeof PROJECT_DESIGN_THEME_MOODS[number];
export type ProjectDesignThemeFit = typeof PROJECT_DESIGN_THEME_FITS[number];
export type ProjectDesignThemeColor = typeof PROJECT_DESIGN_THEME_COLORS[number];
export type ProjectDesignThemeCorners = typeof PROJECT_DESIGN_THEME_CORNERS[number];
export type ProjectDesignThemeSource = typeof PROJECT_DESIGN_THEME_SOURCES[number];

/** One catalog theme: its look as a design's tokens and what describes it. */
export interface ProjectDesignTheme {
  readonly id: string;
  readonly name: string;
  /** Where it came from, and its id there, for attribution. */
  readonly source: ProjectDesignThemeSource;
  readonly upstream: string;
  readonly mode: ProjectDesignThemeMode;
  /** The same theme in the other mode, when the catalog has it. */
  readonly pair?: string;
  readonly mood: readonly ProjectDesignThemeMood[];
  readonly fits: readonly ProjectDesignThemeFit[];
  readonly color: ProjectDesignThemeColor;
  readonly corners: ProjectDesignThemeCorners;
  readonly tokens: ProjectDesignTokens;
  /** WCAG contrast of its text and its quiet words on its background and surfaces, the lower of the two, rounded down. */
  readonly contrast: { readonly text: number; readonly muted: number };
}

/** What the catalog is filtered by: each a single value, every one given must match. */
export interface ProjectDesignThemeFilter {
  readonly mode?: ProjectDesignThemeMode;
  readonly mood?: ProjectDesignThemeMood;
  readonly fits?: ProjectDesignThemeFit;
  readonly color?: ProjectDesignThemeColor;
}

const THEMES = new Map(PROJECT_DESIGN_THEME_ENTRIES.map((theme) => [theme.id, theme] as const));

/** Every catalog theme, in name order with light before dark. */
export const PROJECT_DESIGN_THEMES: readonly ProjectDesignTheme[] = PROJECT_DESIGN_THEME_ENTRIES;

/** One catalog theme by its id; undefined when the catalog has none of that id. */
export function projectDesignTheme(id: string): ProjectDesignTheme | undefined {
  return THEMES.get(id);
}

/** The catalog themes that match every filter given, in catalog order. */
export function projectDesignThemes(filter: ProjectDesignThemeFilter = {}): readonly ProjectDesignTheme[] {
  return PROJECT_DESIGN_THEMES.filter((theme) => (filter.mode === undefined || theme.mode === filter.mode)
    && (filter.mood === undefined || theme.mood.includes(filter.mood)) && (filter.fits === undefined || theme.fits.includes(filter.fits))
    && (filter.color === undefined || theme.color === filter.color));
}

/** A refused theme filter, with what the field takes. */
export class ProjectDesignThemeFilterError extends Error {
  override readonly name = "ProjectDesignThemeFilterError";

  /** Carries the stable DESIGN_THEME_FILTER_INVALID code and the field's allowed values. */
  constructor(readonly detail: string) {
    super("DESIGN_THEME_FILTER_INVALID");
  }
}

/** Reads a filter from untrusted input: only the four fields, each absent or one of its values. */
export function parseProjectDesignThemeFilter(value: Readonly<Record<string, unknown>>): ProjectDesignThemeFilter {
  const fields = { mode: PROJECT_DESIGN_THEME_MODES, mood: PROJECT_DESIGN_THEME_MOODS, fits: PROJECT_DESIGN_THEME_FITS, color: PROJECT_DESIGN_THEME_COLORS } as const;
  const unknown = Object.keys(value).find((key) => !(key in fields) && value[key] !== undefined);
  if (unknown !== undefined) throw new ProjectDesignThemeFilterError(`${unknown}: filter by ${Object.keys(fields).join(", ")}`);
  const filter: Record<string, string> = {};
  for (const [key, allowed] of Object.entries(fields)) {
    const given = value[key];
    if (given === undefined) continue;
    if (typeof given !== "string" || !(allowed as readonly string[]).includes(given)) throw new ProjectDesignThemeFilterError(`${key}: ${allowed.join(", ")}`);
    filter[key] = given;
  }
  return filter as ProjectDesignThemeFilter;
}
