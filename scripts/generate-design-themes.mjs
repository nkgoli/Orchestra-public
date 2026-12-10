/**
 * ADR-484: write the domain's design theme catalog from the vendored upstream themes and Orchestra's curation, or check that it is
 * current (`--check`, run by the service build). `--extract <daisyui-package-dir> <tweakcn-checkout>` first refreshes the vendored
 * upstream values from an unpacked daisyUI package and a tweakcn checkout at the pinned version and commit; it parses their files
 * and never runs them.
 */
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contrast, distance, hex, mix, parseColor, toOklch } from "./lib/design-theme-colors.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const SOURCE = "service/design-themes";
const TARGET = "service/src/domain/project-design-theme-catalog.ts";
/** WCAG AA for body text: words and quiet words keep at least this contrast on the background and on surfaces. */
const MIN_TEXT_CONTRAST = 4.5;
/** The muted colour aims a little above the minimum on the background, so rounding to hex never drops it below. */
const MUTED_TARGET = 4.6;
/** The values Orchestra reads from each upstream theme; everything else upstream is left behind. */
const DAISYUI_VARIABLES = ["color-base-100", "color-base-200", "color-base-300", "color-base-content", "color-primary", "color-secondary",
  "color-accent", "color-neutral", "color-error", "radius-box", "radius-field", "size-field"];
const TWEAKCN_KEYS = ["background", "foreground", "card", "primary", "secondary", "muted", "muted-foreground", "accent", "destructive",
  "chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "radius", "spacing", "font-sans", "font-serif", "font-mono"];

const args = process.argv.slice(2);
const check = args.includes("--check");
const extractAt = args.indexOf("--extract");
const curation = JSON.parse(await readFile(`${SOURCE}/curation.json`, "utf8"));
if (extractAt >= 0) {
  const [daisyuiDir, tweakcnDir] = args.slice(extractAt + 1, extractAt + 3);
  if (daisyuiDir === undefined || tweakcnDir === undefined) throw new Error("DESIGN_THEMES_USAGE: --extract <daisyui-package-dir> <tweakcn-checkout>");
  await extract(path.resolve(daisyuiDir), path.resolve(tweakcnDir));
}
const upstream = JSON.parse(await readFile(`${SOURCE}/upstream.json`, "utf8"));
// The licences keep LF line endings whatever the checkout converts them to, so every platform writes the same catalog.
const content = catalogSource(upstream, curation, {
  daisyui: (await readFile(`${SOURCE}/daisyui.LICENSE`, "utf8")).replaceAll("\r\n", "\n"),
  tweakcn: (await readFile(`${SOURCE}/tweakcn.LICENSE`, "utf8")).replaceAll("\r\n", "\n"),
});
if (check) {
  if ((await readFile(TARGET, "utf8")).replaceAll("\r\n", "\n") !== content) throw new Error(`DESIGN_THEMES_STALE: ${TARGET}; run node scripts/generate-design-themes.mjs`);
} else {
  await writeFile(TARGET, content);
}

/** Reads the pinned upstream themes and writes the values Orchestra uses, with each source's licence. */
async function extract(daisyuiDir, tweakcnDir) {
  const pins = curation.upstreams;
  const daisyuiPackage = JSON.parse(await readFile(path.join(daisyuiDir, "package.json"), "utf8"));
  if (daisyuiPackage.name !== "daisyui" || daisyuiPackage.version !== pins.daisyui.version) {
    throw new Error(`DESIGN_THEMES_UPSTREAM_MISMATCH: daisyui ${daisyuiPackage.version}, pinned ${pins.daisyui.version}`);
  }
  const daisyui = {};
  for (const file of (await readdir(path.join(daisyuiDir, "theme"))).filter((name) => name.endsWith(".css")).sort()) {
    const css = await readFile(path.join(daisyuiDir, "theme", file), "utf8");
    const scheme = /color-scheme:\s*(light|dark)\s*;/u.exec(css)?.[1];
    const variables = Object.fromEntries([...css.matchAll(/--([a-z0-9-]+):\s*([^;]+);/gu)].map(([, name, value]) => [name, value.trim()]));
    const missing = DAISYUI_VARIABLES.filter((name) => variables[name] === undefined);
    if (scheme === undefined || missing.length > 0) throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: daisyui ${file} ${missing.join(" ")}`);
    daisyui[file.slice(0, -4)] = { scheme, variables: Object.fromEntries(DAISYUI_VARIABLES.map((name) => [name, variables[name]])) };
  }
  const commit = execFileSync("git", ["-C", tweakcnDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (commit !== pins.tweakcn.commit) throw new Error(`DESIGN_THEMES_UPSTREAM_MISMATCH: tweakcn ${commit}, pinned ${pins.tweakcn.commit}`);
  const ts = (await import("typescript")).default;
  const defaults = literalObjects(ts, await readFile(path.join(tweakcnDir, "config/theme.ts"), "utf8"));
  const presets = literalObjects(ts, await readFile(path.join(tweakcnDir, "utils/theme-presets.ts"), "utf8"))("defaultPresets");
  const [defaultLight, defaultDark] = [defaults("defaultLightThemeStyles"), defaults("defaultDarkThemeStyles")];
  const tweakcn = {};
  for (const [id, preset] of Object.entries(presets)) {
    // tweakcn's own merge: a preset's light styles over the default light theme; its dark styles over the default dark theme and its light styles.
    const light = { ...defaultLight, ...preset.styles.light };
    const dark = { ...defaultDark, ...preset.styles.light, ...(preset.styles.dark ?? {}) };
    const keep = (styles) => Object.fromEntries(TWEAKCN_KEYS.map((key) => {
      if (typeof styles[key] !== "string") throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: tweakcn ${id} ${key}`);
      return [key, styles[key]];
    }));
    tweakcn[id] = { label: preset.label, light: keep(light), dark: keep(dark) };
  }
  await writeFile(`${SOURCE}/upstream.json`, `${JSON.stringify({
    daisyui: { version: pins.daisyui.version, themes: daisyui },
    tweakcn: { commit: pins.tweakcn.commit, presets: tweakcn },
  }, null, 2)}\n`);
  await writeFile(`${SOURCE}/daisyui.LICENSE`, await readFile(path.join(daisyuiDir, "LICENSE"), "utf8"));
  await writeFile(`${SOURCE}/tweakcn.LICENSE`, await readFile(path.join(tweakcnDir, "LICENSE"), "utf8"));
}

/**
 * Reads a named top-level `const` of a TypeScript file from its syntax tree: string values, references to other top-level string
 * or object constants, and spreads of those. Anything else is refused.
 */
function literalObjects(ts, source) {
  const file = ts.createSourceFile("upstream.ts", source, ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) declarations.set(declaration.name.text, declaration.initializer);
    }
  }
  const resolved = new Map();
  const value = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return value(node.expression);
    if (ts.isIdentifier(node)) {
      if (!declarations.has(node.text)) throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: ${node.text}`);
      if (!resolved.has(node.text)) resolved.set(node.text, value(declarations.get(node.text)));
      return resolved.get(node.text);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const result = {};
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) Object.assign(result, value(property.expression));
        else if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
          result[property.name.text] = value(property.initializer);
        } else throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: ${property.getText(file).slice(0, 40)}`);
      }
      return result;
    }
    throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: ${node.getText(file).slice(0, 40)}`);
  };
  return (name) => {
    const node = declarations.get(name);
    if (node === undefined || !ts.isObjectLiteralExpression(node)) throw new Error(`DESIGN_THEMES_UPSTREAM_INVALID: ${name}`);
    return value(node);
  };
}

/** A length in rem (or px) as whole pixels. */
function pixels(length, at) {
  const match = /^(-?\d*\.?\d+)(rem|px)?$/u.exec(String(length).trim());
  if (match === null) throw new Error(`DESIGN_THEMES_LENGTH_INVALID: ${at} ${length}`);
  return Number(match[1]) * (match[2] === "px" ? 1 : 16);
}

/** A length rounded to whole pixels within a token's bounds. */
function clamp(value, low, high) {
  return Math.min(high, Math.max(low, Math.round(value)));
}

/** The first colour that stands apart from the background, so cards and panels show; otherwise a step from it towards the text. */
function surfaceOf(background, text, candidates) {
  return candidates.find((candidate) => distance(candidate, background) >= 0.012) ?? mix(background, text, 0.05);
}

/**
 * The colour quiet words take: the upstream one when it reads on the background and surfaces, else moved towards the text until it
 * does. One that is the text colour itself starts again between the background and the text, so quiet words stay quieter.
 */
function mutedOf(start, text, background, surface) {
  const reads = (candidate) => contrast(hex(candidate), hex(background)) >= MUTED_TARGET && contrast(hex(candidate), hex(surface)) >= MIN_TEXT_CONTRAST;
  const from = distance(start, text) < 0.04 ? mix(background, text, 0.45) : start;
  if (reads(from)) return from;
  for (let step = 1; step <= 100; step += 1) {
    const candidate = mix(from, text, step / 100);
    if (reads(candidate)) return candidate;
  }
  return text;
}

/**
 * The accent: the most colourful candidate whose hue stands apart from the primary; else the most colourful one that differs from
 * it; else the first candidate.
 */
function accentOf(primary, candidates) {
  const primaryHue = toOklch(primary).h;
  const colourful = candidates.filter((candidate) => toOklch(candidate).C >= 0.06 && distance(candidate, primary) >= 0.05);
  const apart = colourful.filter((candidate) => {
    const gap = Math.abs(toOklch(candidate).h - primaryHue) % 360;
    return Math.min(gap, 360 - gap) >= 30;
  });
  const mostColourful = (list) => [...list].sort((x, y) => toOklch(y).C - toOklch(x).C)[0];
  return mostColourful(apart) ?? mostColourful(colourful) ?? candidates[0];
}

/** The family a colour belongs to, by its OKLCH hue, or gray when it has little colour. */
function family(value) {
  const { C, h } = toOklch(parseColor(value));
  if (C < 0.04) return "gray";
  if (h < 35 || h >= 350) return "red";
  if (h < 75) return "orange";
  if (h < 115) return "yellow";
  if (h < 170) return "green";
  if (h < 215) return "teal";
  if (h < 280) return "blue";
  if (h < 320) return "purple";
  return "pink";
}

/** How round a theme's corners are, from its radius. */
function corners(radius) {
  return radius <= 2 ? "square" : radius < 12 ? "soft" : "round";
}

/** Rounds a contrast ratio down to one decimal, so the figure shown never overstates it. */
function ratio(value) {
  return Math.floor(value * 10) / 10;
}

/** One catalog entry from a theme's upstream colours and lengths and its curation. */
function entry({ id, name, source, upstreamId, mode, colors, radius, spacing, fonts, curated, pair }) {
  const tokens = {
    colors: Object.fromEntries(["primary", "background", "surface", "text", "muted", "accent", "danger"].map((key) => [key, hex(colors[key])])),
    font: curated.font ?? fonts?.font,
    ...((curated.headingFont ?? fonts?.headingFont) === undefined ? {} : { headingFont: curated.headingFont ?? fonts.headingFont }),
    ...(curated.scale === undefined || curated.scale === "regular" ? {} : { scale: curated.scale }),
    radius: clamp(radius, 0, 24), spacing: clamp(spacing, 2, 16),
  };
  if (tokens.font === undefined) throw new Error(`DESIGN_THEMES_FONT_MISSING: ${source} ${upstreamId}`);
  const measured = {
    text: Math.min(contrast(tokens.colors.text, tokens.colors.background), contrast(tokens.colors.text, tokens.colors.surface)),
    muted: Math.min(contrast(tokens.colors.muted, tokens.colors.background), contrast(tokens.colors.muted, tokens.colors.surface)),
  };
  return { id, name, source, upstream: upstreamId, mode, ...(pair === undefined ? {} : { pair }), mood: curated.mood, fits: curated.fits,
    color: family(tokens.colors.primary), corners: corners(tokens.radius), tokens, contrast: { text: ratio(measured.text), muted: ratio(measured.muted) },
    measured };
}

/** Upstream font stacks as the bundled families a design names; the first family Orchestra maps wins. */
function bundledFont(stack, fontMap, at) {
  for (const family of stack.split(",").map((part) => part.trim().replace(/^["']|["']$/gu, ""))) {
    if (fontMap[family] !== undefined) return fontMap[family];
  }
  throw new Error(`DESIGN_THEMES_FONT_UNMAPPED: ${at} ${stack}`);
}

/** Every theme of both sources, curated and checked, in name order with light before dark. */
function catalog(upstreamValues, curated) {
  const entries = [];
  const sourceThemes = { daisyui: Object.keys(upstreamValues.daisyui.themes), tweakcn: Object.keys(upstreamValues.tweakcn.presets) };
  for (const source of ["daisyui", "tweakcn"]) {
    const uncurated = sourceThemes[source].filter((id) => curated[source][id] === undefined);
    const stale = Object.keys(curated[source]).filter((id) => !sourceThemes[source].includes(id));
    if (uncurated.length > 0) throw new Error(`DESIGN_THEMES_UNCURATED: ${source} ${uncurated.join(" ")}`);
    if (stale.length > 0) throw new Error(`DESIGN_THEMES_CURATION_STALE: ${source} ${stale.join(" ")}`);
  }
  for (const [upstreamId, theme] of Object.entries(upstreamValues.daisyui.themes)) {
    const curation = curated.daisyui[upstreamId];
    if (curation.exclude !== undefined) continue;
    const read = (name) => parseColor(theme.variables[`color-${name}`]);
    const [background, text] = [read("base-100"), read("base-content")];
    const surface = surfaceOf(background, text, [read("base-200"), read("base-300")]);
    entries.push(entry({ id: curation.id ?? upstreamId, name: curation.name ?? upstreamId.replace(/^./u, (letter) => letter.toUpperCase()),
      source: "daisyui", upstreamId, mode: theme.scheme, curated: curation,
      colors: { background, surface, text, muted: mutedOf(mix(background, text, 0.45), text, background, surface), primary: read("primary"),
        accent: read("accent"), danger: read("error") },
      radius: pixels(theme.variables["radius-box"], `daisyui ${upstreamId}`),
      // daisyUI sizes fields in steps of --size-field; Orchestra's spacing unit is twice that step.
      spacing: 2 * pixels(theme.variables["size-field"], `daisyui ${upstreamId}`) }));
  }
  for (const [upstreamId, preset] of Object.entries(upstreamValues.tweakcn.presets)) {
    const curation = curated.tweakcn[upstreamId];
    if (curation.exclude !== undefined) continue;
    for (const mode of ["light", "dark"]) {
      const styles = preset[mode];
      const modeCuration = { ...curation, ...(curation[mode] ?? {}) };
      const read = (key) => {
        const value = parseColor(styles[key]);
        if (value.alpha < 1) throw new Error(`DESIGN_THEMES_COLOR_TRANSLUCENT: tweakcn ${upstreamId} ${mode} ${key}`);
        return value;
      };
      const [background, text] = [read("background"), read("foreground")];
      const surface = surfaceOf(background, text, [read("card"), read("muted"), read("secondary")]);
      const primary = read("primary");
      const id = `${curation.id ?? upstreamId}${mode === "dark" ? "-dark" : ""}`;
      entries.push(entry({ id, name: curation.name ?? preset.label, source: "tweakcn", upstreamId, mode,
        pair: `${curation.id ?? upstreamId}${mode === "dark" ? "" : "-dark"}`, curated: modeCuration,
        colors: { background, surface, text, muted: mutedOf(read("muted-foreground"), text, background, surface), primary,
          accent: accentOf(primary, ["accent", "secondary", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5"].map(read)), danger: read("destructive") },
        fonts: { font: bundledFont(styles["font-sans"], curated.fontMap, `tweakcn ${upstreamId}`) },
        radius: pixels(styles.radius, `tweakcn ${upstreamId}`),
        // tweakcn's spacing is Tailwind's 0.25rem step; Orchestra's spacing unit is twice that step.
        spacing: 2 * pixels(styles.spacing, `tweakcn ${upstreamId}`) }));
    }
  }
  const ids = new Set();
  for (const theme of entries) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(theme.id) || ids.has(theme.id)) throw new Error(`DESIGN_THEMES_ID_INVALID: ${theme.id}`);
    ids.add(theme.id);
    const words = (values, vocabulary, at) => {
      if (!Array.isArray(values) || values.length < 1 || values.length > 3 || values.some((value) => !vocabulary.includes(value))
        || new Set(values).size !== values.length) {
        throw new Error(`DESIGN_THEMES_CURATION_INVALID: ${theme.id} ${at}`);
      }
    };
    words(theme.mood, curated.moods, "mood");
    words(theme.fits, curated.fits, "fits");
    if (theme.measured.text < MIN_TEXT_CONTRAST) {
      throw new Error(`DESIGN_THEMES_CONTRAST_LOW: ${theme.id} text ${theme.measured.text.toFixed(2)}; exclude it in curation.json with its reason`);
    }
    if (theme.measured.muted < MIN_TEXT_CONTRAST) throw new Error(`DESIGN_THEMES_CONTRAST_LOW: ${theme.id} muted ${theme.measured.muted.toFixed(2)}`);
  }
  for (const theme of entries) if (theme.pair !== undefined && !ids.has(theme.pair)) delete theme.pair;
  return entries.map(({ measured: _measured, ...theme }) => theme)
    .sort((x, y) => x.name.localeCompare(y.name, "en") || (x.mode === y.mode ? 0 : x.mode === "light" ? -1 : 1) || x.id.localeCompare(y.id));
}

/** The generated TypeScript module: the vocabulary, the catalog and the notices that travel with it. */
function catalogSource(upstreamValues, curated, licenses) {
  const themes = catalog(upstreamValues, curated);
  const { daisyui, tweakcn } = curated.upstreams;
  const notices = `Orchestra design themes

Orchestra converted the colours, corner radii, spacing and fonts of these
themes into its own design tokens, measured their text contrast and added
its own descriptions. Fonts map to the families Orchestra bundles.

daisyUI ${daisyui.version} themes by Pouya Saadeghi, MIT
${daisyui.url}

tweakcn theme presets by Sahaj Jain and contributors, Apache-2.0
${tweakcn.url}

Terms for daisyUI

${licenses.daisyui.trim()}

Terms for tweakcn

${licenses.tweakcn.trimEnd()}
`;
  const json = (value) => JSON.stringify(value);
  const lines = themes.map((theme) => `  ${json(theme)},`);
  return `// Generated by scripts/generate-design-themes.mjs from service/design-themes. Do not edit.
import type { ProjectDesignTheme } from "./project-design-themes.js";

/** ADR-484: the exact upstream theme sets the catalog was made from, with their licences. */
export const PROJECT_DESIGN_THEME_UPSTREAMS = ${json([`daisyUI ${daisyui.version} (MIT)`, `tweakcn ${tweakcn.commit.slice(0, 12)} (Apache-2.0)`])} as const;

/** ADR-484: the words a theme's mood is described in. */
export const PROJECT_DESIGN_THEME_MOODS = ${json(curated.moods)} as const;

/** ADR-484: the kinds of project a theme suits. */
export const PROJECT_DESIGN_THEME_FITS = ${json(curated.fits)} as const;

/** ADR-484: every catalog theme, in name order with light before dark. */
export const PROJECT_DESIGN_THEME_ENTRIES: readonly ProjectDesignTheme[] = [
${lines.join("\n")}
];

/** ADR-484: the upstream licences, which travel with the catalog. */
export const PROJECT_DESIGN_THEME_NOTICES = ${json(notices)};
`;
}
