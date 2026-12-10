/**
 * ADR-476: a design's look as one Design Tokens 2025.10 file, and the Style Dictionary 5 configuration that builds code from it.
 * ADR-480: and the Stylelint rules that keep a project's stylesheets on the variables it builds.
 */
import type { ProjectDesignView } from "@orchestra/schemas/wire";
import { PROJECT_DESIGN_COLORS, PROJECT_DESIGN_FONT_FAMILIES, type ProjectDesignFont } from "../domain/index.js";

/** The format's published schema; the file says which version of the format it follows. */
export const DESIGN_TOKENS_FORMAT_SCHEMA = "https://www.designtokens.org/schemas/2025.10/format.json";

/** The Fontsource package that ships each font the app bundles for designs; the system stacks need none. */
const FONT_PACKAGES: Readonly<Partial<Record<ProjectDesignFont, string>>> = {
  rounded: "@fontsource-variable/nunito",
  inter: "@fontsource-variable/inter",
  outfit: "@fontsource-variable/outfit",
  "space-grotesk": "@fontsource-variable/space-grotesk",
  "playfair-display": "@fontsource-variable/playfair-display",
  "bebas-neue": "@fontsource/bebas-neue",
  caveat: "@fontsource-variable/caveat",
  "instrument-serif": "@fontsource/instrument-serif",
  "instrument-sans": "@fontsource-variable/instrument-sans",
  "newsreader": "@fontsource-variable/newsreader",
  "bitter": "@fontsource-variable/bitter",
  "bricolage-grotesque": "@fontsource-variable/bricolage-grotesque",
  "manrope": "@fontsource-variable/manrope",
  "dm-sans": "@fontsource-variable/dm-sans",
  "sora": "@fontsource-variable/sora",
  "ibm-plex-sans": "@fontsource-variable/ibm-plex-sans",
  "jetbrains-mono": "@fontsource-variable/jetbrains-mono",
};

type TokenSource = Pick<ProjectDesignView, "name" | "revision" | "title" | "tokens">;

/** ADR-480: where a project keeps the token rules; they are the same for every design, so one file serves them all. */
export const DESIGN_TOKEN_STYLELINT_FILE = "design-tokens/stylelint.json";

/**
 * ADR-480: Stylelint's own rules, no plugin, so a check runs them without installing anything in the project: colours come from token
 * variables rather than hex, named colours or colour functions, and corner radii and spacing from var(--…) or a neutral keyword.
 */
export const DESIGN_TOKEN_STYLELINT_CONFIG = {
  rules: {
    "color-no-hex": [true, { message: "Use a token variable such as var(--color-primary), not a hex colour" }],
    "color-named": ["never", { message: "Use a token variable such as var(--color-text), not a named colour" }],
    "function-disallowed-list": [["rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch"], { message: "Use a token variable, not a colour function" }],
    "declaration-property-value-allowed-list": [{
      "/^border(-[a-z]+)*-radius$/": ["/var\\(--/", "0", "50%", "inherit", "initial", "unset"],
      "/^(padding|margin|gap|row-gap|column-gap)(-[a-z]+)*$/": ["/var\\(--/", "0", "auto", "inherit", "initial", "unset"],
    }, { message: "Use a radius or spacing token variable such as var(--spacing)" }],
  },
} as const;

/**
 * ADR-480: the command that runs the token rules over a project's stylesheets, at an exact Stylelint version, leaving out the token files
 * themselves and build output. It is also a check the human can add in one step (Settings, Checks).
 */
export const DESIGN_TOKEN_STYLELINT_COMMAND = `npx --yes stylelint@18.1.0 "**/*.css" --config ${DESIGN_TOKEN_STYLELINT_FILE} --ignore-pattern design-tokens/ `
  + "--ignore-pattern dist/ --ignore-pattern build/ --ignore-pattern out/ --ignore-pattern coverage/ --ignore-pattern .next/ --allow-empty-input";

/** A `#rrggbb` colour as the format's sRGB value, with its hex as the fallback. */
function srgb(hex: string): { readonly colorSpace: "srgb"; readonly components: readonly number[]; readonly hex: string } {
  const value = hex.toLowerCase();
  if (!/^#[0-9a-f]{6}$/u.test(value)) throw new Error("DESIGN_TOKEN_COLOR_INVALID");
  const channel = (offset: number) => Number((Number.parseInt(value.slice(offset, offset + 2), 16) / 255).toFixed(4));
  return { colorSpace: "srgb", components: [channel(1), channel(3), channel(5)], hex: value };
}

/** The family stack Design mode draws a font with, one family per entry, most preferred first. */
function fontStack(font: ProjectDesignFont): string[] {
  return PROJECT_DESIGN_FONT_FAMILIES[font].split(",").map((family) => family.trim().replace(/^"(.*)"$/u, "$1"));
}

/**
 * The design's look as one token file: its seven colours, its body and heading fonts, its corner radius and spacing unit,
 * and, under `$extensions`, where it came from, its type scale and the font packages its bundled fonts ship in.
 */
export function projectDesignTokenFile(view: TokenSource): Record<string, unknown> {
  const { tokens } = view;
  const headingFont = tokens.headingFont ?? tokens.font;
  const fontPackages = [...new Set([tokens.font, headingFont].flatMap((font) => FONT_PACKAGES[font] ?? []))];
  return {
    $schema: DESIGN_TOKENS_FORMAT_SCHEMA,
    $description: `The look of Designs/${view.name} (${view.title}) at revision ${view.revision}.`,
    color: {
      $type: "color",
      ...Object.fromEntries(PROJECT_DESIGN_COLORS.map((name) => [name, { $value: srgb(tokens.colors[name]) }])),
    },
    font: {
      $type: "fontFamily",
      body: { $value: fontStack(tokens.font) },
      heading: { $value: fontStack(headingFont) },
    },
    radius: { $type: "dimension", $value: { value: tokens.radius, unit: "px" } },
    spacing: { $type: "dimension", $value: { value: tokens.spacing, unit: "px" } },
    $extensions: {
      "orchestra.design": {
        cite: `Designs/${view.name}`,
        revision: view.revision,
        scale: tokens.scale ?? "regular",
        font: tokens.font,
        headingFont,
        ...(fontPackages.length === 0 ? {} : { fontPackages }),
      },
    },
  };
}

/** A Style Dictionary 5 configuration that builds the file into `:root` custom properties and a Tailwind v4 `@theme` block. */
export function projectDesignTokenBuild(name: string): Record<string, unknown> {
  return {
    source: [`design-tokens/${name}.tokens.json`],
    usesDtcg: true,
    platforms: {
      css: {
        transformGroup: "css",
        buildPath: "design-tokens/",
        files: [
          { destination: `${name}.css`, format: "css/variables" },
          { destination: `${name}.theme.css`, format: "css/variables", options: { selector: "@theme" } },
        ],
      },
    },
  };
}

/** What `design_read(tokens: true)` returns: the token file, where to keep it, and how to build the project's styles from it. */
export function projectDesignTokensRead(view: TokenSource): Record<string, unknown> {
  const config = `design-tokens/${view.name}.style-dictionary.json`;
  return {
    cite: `Designs/${view.name}`,
    revision: view.revision,
    format: "Design Tokens 2025.10",
    file: `design-tokens/${view.name}.tokens.json`,
    tokens: projectDesignTokenFile(view),
    styleDictionary: { file: config, config: projectDesignTokenBuild(view.name), command: `npx style-dictionary@5 build --config ${config}` },
    // ADR-480: the rules that keep the project's stylesheets on these variables.
    stylelint: { file: DESIGN_TOKEN_STYLELINT_FILE, config: DESIGN_TOKEN_STYLELINT_CONFIG, command: DESIGN_TOKEN_STYLELINT_COMMAND },
    next: "Save tokens at file and the configuration at styleDictionary.file, run its command, then import the CSS it builds " +
      "(the .theme.css file in Tailwind v4) and install the fontPackages. Style with these variables (--color-primary, " +
      "--font-heading, --radius, --spacing) rather than copying values. Save the rules at stylelint.file and run stylelint.command " +
      "before you report: it fails on a hard-coded colour, radius or spacing. Read the tokens again and rebuild when the design changes.",
  };
}
