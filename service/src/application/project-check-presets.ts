/**
 * ADR-480: checks the human can add to Settings → Checks in one step. Each runs a tool at an exact version, which npx downloads on
 * its first run, or the project's own tests. The human chooses and may edit each before saving; Orchestra never adds one itself.
 */
import { DESIGN_TOKEN_STYLELINT_COMMAND } from "./project-design-tokens.js";

/** The rules eslint-plugin-jsx-a11y 6.10.2 recommends, which oxlint implements for JSX and TSX without a configuration. */
const RECOMMENDED_JSX_A11Y_RULES = ["alt-text", "anchor-has-content", "anchor-is-valid", "aria-activedescendant-has-tabindex", "aria-props",
  "aria-proptypes", "aria-role", "aria-unsupported-elements", "autocomplete-valid", "click-events-have-key-events", "heading-has-content",
  "html-has-lang", "iframe-has-title", "img-redundant-alt", "interactive-supports-focus", "label-has-associated-control", "media-has-caption",
  "mouse-events-have-key-events", "no-access-key", "no-autofocus", "no-distracting-elements", "no-interactive-element-to-noninteractive-role",
  "no-noninteractive-element-interactions", "no-noninteractive-element-to-interactive-role", "no-noninteractive-tabindex", "no-redundant-roles",
  "no-static-element-interactions", "role-has-required-aria-props", "role-supports-aria-props", "scope", "tabindex-no-positive"] as const;

/** One suggested check: a stable id, the name and command it adds, and what it finds. */
export interface ProjectCheckPreset {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly description: string;
}

/** ADR-480: the suggested checks, in the order Settings lists them. */
export const PROJECT_CHECK_PRESETS: readonly ProjectCheckPreset[] = Object.freeze([
  Object.freeze({ id: "design-anti-patterns", name: "Design anti-patterns", command: "npx --yes impeccable@4.10.0 detect .",
    description: "Impeccable's detector (Apache-2.0) finds the tells of template interfaces, such as purple gradients, overused fonts, low contrast, "
      + "cramped spacing and nested cards." }),
  Object.freeze({ id: "design-tokens", name: "Design tokens", command: DESIGN_TOKEN_STYLELINT_COMMAND,
    description: "Stylelint (MIT) runs the rules a design's token file comes with (design-tokens/stylelint.json): colours, corner radii and spacing "
      + "come from the token variables." }),
  Object.freeze({ id: "accessibility-lint", name: "Accessibility lint",
    command: `npx --yes oxlint@1.94.0 --jsx-a11y-plugin -A all ${RECOMMENDED_JSX_A11Y_RULES.map((rule) => `-D jsx-a11y/${rule}`).join(" ")}`,
    description: "oxlint (MIT) runs the 31 rules eslint-plugin-jsx-a11y recommends over JSX and TSX: alternative text, labels, keyboard access "
      + "and ARIA." }),
  Object.freeze({ id: "playwright-tests", name: "Playwright tests", command: "npx --no-install playwright test",
    description: "The project's own Playwright tests, run with the Playwright Test version the project installs." }),
]);
