#!/usr/bin/env node
/** Checks required editor theme tokens and stylesheet rules; this is a source-shape gate, not rendered visual validation. */


import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contrast, luminance } from "./lib/design-theme-colors.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STYLESHEET = join(REPO_ROOT, "app", "src", "ui", "orchestra.css");
const TEAM_STYLESHEET = join(REPO_ROOT, "app", "src", "ui", "team-setup.css");

/** Read explicit root declarations in source order. A swatch or commented example cannot supply a missing token. */
function rootTokens(css, selector) {
  const tokens = new Map();
  for (const [, block] of css.matchAll(selector)) {
    for (const [, name, value] of block.matchAll(/(?:^|;)\s*(color-scheme|--o-[\w-]+)\s*:\s*([^;]+)/gu)) {
      tokens.set(name, value.trim());
    }
  }
  return tokens;
}

/** Check the actual text and surface pairs so tuning a hue does not require rewriting the gate. */
function inspectDarkPalette(tokens, failures) {
  if (tokens.get("color-scheme") !== "dark") failures.push("Dark requires an explicit dark color-scheme.");
  const missing = new Set();
  function color(name) {
    const value = tokens.get("--o-" + name);
    if (/^#[0-9a-f]{6}$/iu.test(value)) return value;
    if (!missing.has(name)) failures.push("Dark requires an opaque hex color for --o-" + name + ".");
    missing.add(name);
  }
  function above(foreground, background, minimum) {
    const ink = color(foreground);
    const base = color(background);
    if (ink && base && (luminance(ink) <= luminance(base) || contrast(ink, base) < minimum)) {
      failures.push(`Dark --o-${foreground} must be lighter than --o-${background} with at least ${minimum}:1 contrast.`);
    }
  }

  // Normal text and focus rings on their supported surfaces.
  for (const surface of ["bg", "nav", "surface", "surface-soft", "accent-soft"]) {
    for (const text of ["ink", "ink-muted", "accent", "accent-strong"]) above(text, surface, 4.5);
    above("focus", surface, 3);
  }
  for (const surface of ["reading-rail", "reading-bg", "reading-selected"]) {
    for (const text of ["reading-ink", "reading-muted", "rail-ink", "rail-ink-muted", "accent-strong"]) above(text, surface, 4.5);
    above("focus", surface, 3);
  }

  // Product-specific depth and hierarchy checks. Subtle surface steps are separate from text contrast.
  above("reading-bg", "reading-rail", 1.08);
  above("reading-selected", "reading-rail", 1.3);
  above("reading-line", "reading-bg", 1.2);
  above("surface", "bg", 1.08);
  above("surface", "nav", 1.05);
  above("surface-soft", "surface", 1.12);
  above("accent-soft", "surface", 1.15);
  above("line", "surface", 1.2);
  above("line-strong", "line", 1.4);
  above("ink", "ink-muted", 1.4);
  above("reading-ink", "reading-muted", 1.4);
  above("rail-ink", "rail-ink-muted", 1.4);
  above("accent-strong", "accent", 1.1);
}

/** Collects failures for explicit themes, shared layout, readable navigation, and status/reduced-motion rules. */
export function inspectWorkspaceTheme(stylesheet, rosterStylesheet = stylesheet) {
  const failures = [];
  // Only unqualified root declarations define Graphite. A preview swatch or an
  // opt-in palette elsewhere in the stylesheet must not satisfy this check.
  const css = stylesheet.replace(/\/\*[\s\S]*?\*\//gu, "");
  const defaults = rootTokens(css, /^\s*:root\s*\{([^{}]*)\}/gmu);
  for (const [name, value] of Object.entries({
    "color-scheme": "only light",
    "--o-bg": "#ffffff",
    "--o-ink": "#20211f",
    "--o-accent": "#292a27",
    "--o-focus": "#52564f",
  })) {
    if (defaults.get(name) !== value) failures.push(`Graphite requires ${value} for ${name} in the default palette.`);
  }
  inspectDarkPalette(rootTokens(css, /^\s*:root\[data-theme="dark"\]\s*\{([^{}]*)\}/gmu), failures);
  if (
    !/\.factory-rail\s*\{[^}]*\bheight:\s*100%\s*;[^}]*\bmargin:\s*0\s*;[^}]*\bborder-right:[^;]+;[^}]*\bborder-radius:\s*0\s*;[^}]*\bbox-shadow:\s*none\s*;[^}]*\bbackdrop-filter:\s*blur\(/su.test(
      stylesheet,
    )
  ) {
    failures.push(
      "The navigation rail must remain a continuous full-height frosted surface.",
    );
  }
  if (/@media\s*\(\s*prefers-color-scheme:/u.test(stylesheet)) {
    failures.push(
      "Appearance must follow the explicit persisted choice, not an implicit media-query branch.",
    );
  }
  if (
    !/\.agent-activity-rail--primary \.agent-work-narrative__stream-shell\s*\{[^}]*max-width:\s*980px;[^}]*flex:\s*0 1 980px;/su.test(
      stylesheet,
    )
  ) {
    failures.push(
      "The unified primary live-output stream must use one non-growing 980-pixel column.",
    );
  }
  if (
    !/\.agent-activity-rail--primary \.agent-output-files\s*\{[^}]*width:\s*min\(calc\(100% - 40px\), 912px\);[^}]*margin:\s*0 auto 18px;/su.test(
      stylesheet,
    )
  ) {
    failures.push(
      "The generated-output disclosure must align with the primary live-output column.",
    );
  }
  if (
    !/\/\* P8-103[^]*?\.workspace-tabs\s*\{[^}]*border-radius:\s*0\s*;[^}]*box-shadow:\s*none\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push("Contextual tabs must use the flat professional editor treatment.");
  }
  const roster = /\.team-setup__roster\s*\{([^}]*)\}/u.exec(rosterStylesheet)?.[1] ?? "";
  const shadow = /\bbox-shadow:\s*([^;}]*)/u.exec(roster)?.[1].trim();
  if (
    !/\bborder:\s*1px solid var\(--o-line\)\s*;/u.test(roster) ||
    !/\bborder-radius:\s*10px\s*;/u.test(roster) ||
    !/\bbackground:\s*var\(--o-surface\)\s*;/u.test(roster) ||
    (shadow !== undefined && shadow !== "none")
  ) {
    failures.push("Team configuration must use compact, non-floating editor panels.");
  }
  if (
    !/\/\* P8-104[^]*?\.factory-settings__appearance\s*\{[^}]*border-radius:\s*5px\s*;[^}]*background:\s*var\(--o-nav\)\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push("Settings must expose the compact editor appearance control.");
  }
  if (
    !/\/\* P8-105[^]*?\.factory-message--team > div,\s*\.factory-message--manager > div\s*\{[^}]*border:\s*0\s*;[^}]*border-bottom:\s*1px solid var\(--o-line\)\s*;[^}]*border-radius:\s*0\s*;[^}]*background:\s*transparent\s*;[^}]*box-shadow:\s*none\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push("Project Chat must use flat rows instead of speaker cards.");
  }
  if (
    !/\/\* P8-105[^]*?\.agent-work-narrative__note,\s*\.agent-work-narrative__note--modelOutput,[^]*?\.agent-work-narrative__stream-entry\.is-live \.agent-work-narrative__note\s*\{[^}]*border:\s*0\s*;[^}]*border-radius:\s*0\s*;[^}]*background:\s*transparent\s*;[^}]*box-shadow:\s*none\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push("Live agent updates must use flat rows instead of bubbles.");
  }
  if (
    !/\/\* P8-107[^]*?\.factory-message--human\s*\{[^}]*border:\s*1px solid[^;]+;[^}]*border-radius:\s*18px\s*;[^}]*background:\s*color-mix\([^;]+;[^}]*box-shadow:\s*none\s*;[^]*?:root\[data-theme="dark"\] \.factory-message--human\s*\{[^}]*background:\s*#21262d\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Human Project Chat turns must retain their restrained light and dark message bubble.",
    );
  }
  if (
    !/\/\* P8-109[^]*?\.factory-chat__timeline > li \+ li\s*\{[^}]*margin-top:\s*16px\s*;[^]*?\.factory-chat__timeline > li\.factory-chat__timeline-item--continuation\s*\{[^}]*margin-top:\s*6px\s*;[^]*?\.factory-chat__timeline > li\.factory-chat__timeline-item--human\s*\{[^}]*padding-block:\s*4px\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Project Chat must retain readable new-turn, continuation, and human-bubble spacing.",
    );
  }
  if (
    !/\/\* P8-110[^]*?:root\[data-theme="dark"\] \.factory-character-picker button\s*\{[^}]*background:\s*var\(--o-nav\)\s*;[^}]*color:\s*var\(--o-ink\)\s*;[^]*?:root\[data-theme="dark"\] \.factory-character-picker button\[aria-pressed="true"\]\s*\{[^}]*background:\s*color-mix\([^;]+;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Character choices must remain legible in the explicit dark editor theme.",
    );
  }
  if (
    !/\/\* UI-121\/162, ADR-162:[^]*?\.team-activity-status\s*\{[^}]*width:\s*min\(820px, calc\(100% - 40px\)\)\s*;[^}]*min-height:\s*40px\s*;[^}]*margin:\s*0 auto 6px\s*;[^]*?\.team-activity-status__item\s*\{[^}]*min-height:\s*40px\s*;[^}]*display:\s*flex\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Project Chat routine activity must remain in the compact canonical status lane.",
    );
  }
  if (
    !/\/\* P8-112[^]*?\.factory-chat__timeline\s*\{[^}]*padding-block:\s*22px 36px\s*;[^]*?\.factory-chat__timeline > li \+ li\s*\{[^}]*margin-top:\s*24px\s*;[^]*?\.factory-chat__timeline > li\.factory-chat__timeline-item--continuation\s*\{[^}]*margin-top:\s*12px\s*;[^]*?\.factory-message--team > div,\s*\.factory-message--manager > div\s*\{[^}]*padding-bottom:\s*20px\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Project Chat must retain relaxed transcript, continuation, and message padding.",
    );
  }
  if (
    !/\/\* P9-20[^]*?\.service-startup\s*\{[^}]*color:\s*var\(--o-ink\)\s*;[^}]*background:\s*var\(--o-surface-soft\)\s*;[^]*?\.service-startup__card\s*\{[^}]*border:\s*1px solid var\(--o-line\)\s*;[^}]*border-radius:\s*1rem\s*;[^}]*background:\s*var\(--o-surface\)\s*;[^]*?\.service-startup__mark\s*\{[^}]*background:\s*linear-gradient\(145deg, var\(--o-accent\), var\(--o-accent-strong\)\)\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "The startup shell must use the editor surface and accent tokens.",
    );
  }
  if (
    !/\/\* P10-08[^]*?--o-sidebar-glass:[^;]+;[^]*?\.factory-rail,\s*:root\[data-theme="dark"\] \.factory-rail\s*\{[^}]*background:\s*var\(--o-sidebar-glass\)\s*;[^}]*backdrop-filter:\s*blur\(26px\) saturate\(128%\)\s*;[^]*?\.agent-work-narrative__stream-entry \+ \.agent-work-narrative__stream-entry,\s*\.factory-message--team > div,\s*\.factory-message--manager > div\s*\{[^}]*border-color:\s*var\(--o-shell-line\)\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "The release shell must keep one cohesive glass navigation and flat stream surface system.",
    );
  }
  if (
    !/\/\* P10UX-17[^]*?\.factory-rail__channels button,[^}]*\{[^}]*color:\s*var\(--o-rail-ink\)\s*;[^]*?\.factory-rail > h2,[^}]*\{[^}]*color:\s*var\(--o-rail-ink-muted\)\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Dark navigation destinations and metadata must retain their brighter rail-specific contrast hierarchy.",
    );
  }
  if (
    !/\/\* P10-08[^]*?\.agent-status-avatar--ready\s*\{[^}]*--agent-status-color:\s*#2da66f\s*;[^]*?\.agent-status-avatar--warning\s*\{[^}]*--agent-status-color:\s*#d98b25\s*;[^}]*--agent-status-pulse-duration:\s*2\.4s\s*;[^]*?\.agent-status-avatar--failed\s*\{[^}]*--agent-status-color:\s*#e5484d\s*;[^}]*--agent-status-pulse-duration:\s*1\.25s\s*;[^]*?\.agent-status-avatar--working\s*\{[^}]*--agent-status-color:\s*#2da66f\s*;[^}]*--agent-status-pulse-duration:\s*1\.8s\s*;[^]*?\.agent-status-avatar--warning::before,\s*\.agent-status-avatar--failed::before,\s*\.agent-status-avatar--working::before\s*\{[^}]*animation:\s*agent-status-avatar-pulse var\(--agent-status-pulse-duration\) ease-out infinite\s*;[^]*?@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^]*?\.agent-status-avatar--warning::before,\s*\.agent-status-avatar--failed::before,\s*\.agent-status-avatar--working::before\s*\{[^}]*animation:\s*none\s*;/u.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Agent avatars must retain calm green ready, pulsing orange warning, urgent red failed, and pulsing green working halos with reduced-motion support.",
    );
  }
  if (
    !/\/\* P10UX-12[^]*?--o-chat-header-height:\s*38px\s*;[^}]*--o-chat-header-shadow:[^;]+;/u.test(
      stylesheet,
    ) ||
    !/\.factory-chat__project-header--workspace\s*\{[^}]*min-height:\s*var\(--o-chat-header-height\)\s*;[^}]*background:\s*var\(--o-bg\)\s*;[^}]*box-shadow:\s*var\(--o-chat-header-shadow\)\s*;/su.test(
      stylesheet,
    ) ||
    !/\.agent-activity-rail__header,\s*\.agent-activity-rail--primary \.agent-activity-rail__header\s*\{[^}]*min-height:\s*var\(--o-chat-header-height\)\s*;[^}]*background:\s*var\(--o-bg\)\s*;[^}]*box-shadow:\s*var\(--o-chat-header-shadow\)\s*;/su.test(
      stylesheet,
    ) ||
    !/\.agent-activity-rail__header-inner\s*\{[^}]*width:\s*100%\s*;[^}]*min-height:\s*var\(--o-chat-header-height\)\s*;[^}]*margin-inline:\s*0\s*;[^}]*padding:\s*2px 12px\s*;/su.test(
      stylesheet,
    )
  ) {
    failures.push(
      "Project Chat and Agent Chat headers must share compact full-width geometry, elevation, and the active editor canvas color.",
    );
  }
  return failures;
}

/** Runs the stylesheet gate only when this script is the CLI entry point. */
function isMain() {
  return process.argv[1]?.endsWith("check-ui-theme.mjs") ?? false;
}

if (isMain()) {
  const failures = inspectWorkspaceTheme(readFileSync(STYLESHEET, "utf8"), readFileSync(TEAM_STYLESHEET, "utf8"));
  if (failures.length > 0) {
    process.stderr.write("UI theme gate failed:\n");
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("UI theme valid: reachable workspace uses verified light and dark editor systems.\n");
  }
}
