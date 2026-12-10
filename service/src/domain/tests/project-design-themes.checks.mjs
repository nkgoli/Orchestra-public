/**
 * Checks the design theme catalog (ADR-484): the themes made from daisyUI and tweakcn, each a valid look whose words read on its
 * background and surfaces; filters; a design's theme and suggested themes; applying a theme; and what a design may newly name.
 */

import assert from "node:assert/strict";
import {
  PROJECT_DESIGN_DEFAULT_TOKENS,
  PROJECT_DESIGN_THEMES,
  PROJECT_DESIGN_THEME_COLORS,
  PROJECT_DESIGN_THEME_CORNERS,
  PROJECT_DESIGN_THEME_FITS,
  PROJECT_DESIGN_THEME_MOODS,
  PROJECT_DESIGN_THEME_NOTICES,
  PROJECT_DESIGN_THEME_UPSTREAMS,
  ProjectDesignError,
  ProjectDesignThemeFilterError,
  assertProjectDesignThemesKnown,
  parseProjectDesignDocument,
  parseProjectDesignThemeFilter,
  projectDesignInks,
  projectDesignTheme,
  projectDesignThemes,
  themeProjectDesign,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

/** WCAG 2 contrast between two #rrggbb colours, computed here on its own so the catalog's figures are checked, not trusted. */
function contrast(first, second) {
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [lighter, darker] = [luminance(first), luminance(second)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

const screens = [{ id: "home", title: "Home", content: [] }];

/** Verifies the catalog and a design's themes. */
export async function verifyContract() {
  await assertContractCase("ADR-484: the catalog holds daisyUI's and tweakcn's themes in light and dark, each a valid look whose words read on its background and surfaces", () => {
    assert.ok(PROJECT_DESIGN_THEMES.length >= 100 && PROJECT_DESIGN_THEMES.length <= 256, `${PROJECT_DESIGN_THEMES.length} themes`);
    assert.deepEqual([...new Set(PROJECT_DESIGN_THEMES.map(({ source }) => source))].sort(), ["daisyui", "tweakcn"]);
    assert.deepEqual([...new Set(PROJECT_DESIGN_THEMES.map(({ mode }) => mode))].sort(), ["dark", "light"]);
    assert.equal(new Set(PROJECT_DESIGN_THEMES.map(({ id }) => id)).size, PROJECT_DESIGN_THEMES.length);
    for (const theme of PROJECT_DESIGN_THEMES) {
      // Its tokens are a design's tokens, already in canonical form.
      assert.deepEqual(parseProjectDesignDocument({ title: theme.name, tokens: theme.tokens, screens }).tokens, theme.tokens, theme.id);
      const { colors } = theme.tokens;
      const measured = (color) => Math.min(contrast(color, colors.background), contrast(color, colors.surface));
      assert.ok(measured(colors.text) >= 4.5, `${theme.id} text ${measured(colors.text)}`);
      assert.ok(measured(colors.muted) >= 4.5, `${theme.id} muted ${measured(colors.muted)}`);
      // Template buttons and labels also put words directly on coloured fills.
      const inks = projectDesignInks(colors);
      for (const [role, fill] of Object.entries(colors)) {
        assert.ok(contrast(inks[role], fill) >= 4.5, `${theme.id} ink on ${role}`);
      }
      // The figures shown never overstate what the colours measure.
      assert.ok(theme.contrast.text <= measured(colors.text) && theme.contrast.text > measured(colors.text) - 0.1, theme.id);
      assert.ok(theme.contrast.muted <= measured(colors.muted) && theme.contrast.muted > measured(colors.muted) - 0.1, theme.id);
      assert.ok(theme.mood.length >= 1 && theme.mood.every((mood) => PROJECT_DESIGN_THEME_MOODS.includes(mood)), theme.id);
      assert.ok(theme.fits.length >= 1 && theme.fits.every((fit) => PROJECT_DESIGN_THEME_FITS.includes(fit)), theme.id);
      assert.ok(PROJECT_DESIGN_THEME_COLORS.includes(theme.color) && PROJECT_DESIGN_THEME_CORNERS.includes(theme.corners), theme.id);
      // A theme and its other mode name each other.
      if (theme.pair !== undefined) assert.equal(projectDesignTheme(theme.pair)?.pair, theme.id, theme.id);
    }
    // In name order, light before dark.
    const order = PROJECT_DESIGN_THEMES.map(({ id }) => id);
    assert.deepEqual(order, [...PROJECT_DESIGN_THEMES].sort((x, y) => x.name.localeCompare(y.name, "en") || (x.mode === y.mode ? 0 : x.mode === "light" ? -1 : 1))
      .map(({ id }) => id));
    // Brand look-alikes stay out.
    for (const brand of ["twitter", "vercel", "supabase", "claude", "t3-chat", "doom-64"]) {
      assert.equal(PROJECT_DESIGN_THEMES.some(({ upstream, source }) => source === "tweakcn" && upstream === brand), false, brand);
    }
    // The upstream sets are pinned and their licences travel with the catalog.
    assert.deepEqual(PROJECT_DESIGN_THEME_UPSTREAMS, ["daisyUI 5.8.3 (MIT)", "tweakcn a3b47b37cba9 (Apache-2.0)"]);
    assert.match(PROJECT_DESIGN_THEME_NOTICES, /MIT License\s+Copyright \(c\) 2020 Pouya Saadeghi/u);
    assert.match(PROJECT_DESIGN_THEME_NOTICES, /Apache License\s+Version 2\.0, January 2004/u);
  });

  await assertContractCase("ADR-484: the catalog filters by mode, mood, fits and color, every filter given at once, and refuses any other filter", () => {
    assert.equal(projectDesignThemes().length, PROJECT_DESIGN_THEMES.length);
    const dark = projectDesignThemes({ mode: "dark" });
    assert.ok(dark.length > 0 && dark.every(({ mode }) => mode === "dark"));
    const calmDashboards = projectDesignThemes({ mood: "calm", fits: "dashboards", color: "blue" });
    assert.ok(calmDashboards.length > 0 && calmDashboards.every(({ mood, fits, color }) => mood.includes("calm") && fits.includes("dashboards") && color === "blue"));
    assert.deepEqual(parseProjectDesignThemeFilter({ mode: "light", mood: "playful", fits: "games", color: "pink" }),
      { mode: "light", mood: "playful", fits: "games", color: "pink" });
    assert.deepEqual(parseProjectDesignThemeFilter({ mode: undefined }), {});
    for (const [value, detail] of [[{ mode: "sepia" }, "mode: light, dark"], [{ mood: ["calm"] }, `mood: ${PROJECT_DESIGN_THEME_MOODS.join(", ")}`],
      [{ query: "blue" }, "query: filter by mode, mood, fits, color"]]) {
      assert.throws(() => parseProjectDesignThemeFilter(value), (error) => error instanceof ProjectDesignThemeFilterError
        && error.message === "DESIGN_THEME_FILTER_INVALID" && error.detail === detail, detail);
    }
  });

  await assertContractCase("ADR-484: a design records the theme its look started from, and with no tokens takes the theme's", () => {
    const nord = projectDesignTheme("nord");
    assert.ok(nord !== undefined && nord.source === "daisyui");
    const themed = parseProjectDesignDocument({ title: "Ledger", theme: "nord", screens });
    assert.deepEqual(themed.tokens, nord.tokens);
    assert.equal(themed.theme, "nord");
    // Its own tokens win, over the defaults as ever; the theme stays as where the look started.
    const adjusted = parseProjectDesignDocument({ title: "Ledger", theme: "nord", tokens: { colors: { primary: "#112233" } }, screens });
    assert.deepEqual(adjusted.tokens, { ...PROJECT_DESIGN_DEFAULT_TOKENS, colors: { ...PROJECT_DESIGN_DEFAULT_TOKENS.colors, primary: "#112233" } });
    assert.equal(adjusted.theme, "nord");
    // Canonical form reads the same again, and an HTML design carries them too.
    assert.deepEqual(parseProjectDesignDocument(themed), themed);
    const html = parseProjectDesignDocument({ format: "html", title: "Site", theme: "silk", screens: [{ id: "home", title: "Home", html: "<main><h1>Hi</h1></main>" }] });
    assert.deepEqual([html.theme, html.tokens], ["silk", projectDesignTheme("silk").tokens]);
    rejects(() => parseProjectDesignDocument({ title: "Ledger", theme: "no-such-theme", screens }), "DESIGN_THEME_UNKNOWN", "theme: a theme design_themes lists");
    rejects(() => parseProjectDesignDocument({ title: "Ledger", theme: "Nord", screens }), "DESIGN_THEME_INVALID", "theme: a theme id design_themes lists, such as nord");
  });

  await assertContractCase("ADR-484: a design keeps up to three suggested themes, each once with a one-line reason, first choice first", () => {
    const suggestions = [{ theme: "nord", reason: "Calm and clear for long sessions." }, { theme: "corporate", reason: "Familiar to finance teams." },
      { theme: "modern-minimal-dark", reason: "A dark option for night shifts." }];
    const document = parseProjectDesignDocument({ title: "Ledger", theme: "nord", themeSuggestions: suggestions, screens });
    assert.deepEqual(document.themeSuggestions, suggestions);
    assert.equal("themeSuggestions" in parseProjectDesignDocument({ title: "Ledger", themeSuggestions: [], screens }), false);
    const at = (value) => parseProjectDesignDocument({ title: "Ledger", themeSuggestions: value, screens });
    rejects(() => at([...suggestions, { theme: "dim", reason: "Four." }]), "DESIGN_THEME_SUGGESTIONS_INVALID",
      "themeSuggestions: up to 3 of {theme, reason}, your first choice first");
    rejects(() => at([suggestions[0], { ...suggestions[0], reason: "Again." }]), "DESIGN_THEME_SUGGESTIONS_INVALID", "themeSuggestions[1].theme: suggest each theme once");
    rejects(() => at([{ theme: "nord", reason: "x".repeat(121) }]), "DESIGN_THEME_SUGGESTIONS_INVALID", "themeSuggestions[0].reason: text of 1 to 120 characters on one line");
    rejects(() => at([{ theme: "nord", reason: "Fine.", score: 9 }]), "DESIGN_THEME_SUGGESTIONS_INVALID",
      "themeSuggestions[0].score: not a field; themeSuggestions[0] takes theme, reason");
  });

  await assertContractCase("ADR-484: applying a theme changes the look only, suggestions are replaced or cleared, and a design newly names only catalog themes", () => {
    const base = parseProjectDesignDocument({ title: "Ledger", summary: "Books.", wireframe: true, screens,
      themeSuggestions: [{ theme: "nord", reason: "Calm." }] });
    const applied = themeProjectDesign(base, { theme: "dracula" });
    assert.deepEqual(applied, { ...base, tokens: projectDesignTheme("dracula").tokens, theme: "dracula" });
    const suggested = themeProjectDesign(applied, { suggestions: [{ theme: "dim", reason: "Softer at night." }] });
    assert.deepEqual([suggested.theme, suggested.tokens, suggested.themeSuggestions], ["dracula", applied.tokens, [{ theme: "dim", reason: "Softer at night." }]]);
    assert.equal("themeSuggestions" in themeProjectDesign(suggested, { suggestions: [] }), false);
    rejects(() => themeProjectDesign(base, {}), "DESIGN_THEME_INVALID", "theme or suggestions: a theme to apply, the suggestions to keep, or both");
    rejects(() => themeProjectDesign(base, { theme: "no-such-theme" }), "DESIGN_THEME_UNKNOWN");
    // A theme a later catalog no longer lists stays readable on the design that named it, and is refused anywhere new.
    const retired = { ...base, theme: "retired-theme", themeSuggestions: [{ theme: "retired-theme", reason: "Old." }] };
    assertProjectDesignThemesKnown(retired, retired);
    assertProjectDesignThemesKnown({ ...retired, themeSuggestions: [{ theme: "nord", reason: "Calm." }] }, retired);
    rejects(() => assertProjectDesignThemesKnown(retired, base), "DESIGN_THEME_UNKNOWN", "theme: a theme design_themes lists");
    rejects(() => assertProjectDesignThemesKnown({ ...base, themeSuggestions: [{ theme: "nord", reason: "Calm." }, { theme: "gone", reason: "Old." }] }),
      "DESIGN_THEME_UNKNOWN", "themeSuggestions[1].theme: a theme design_themes lists");
  });
}
