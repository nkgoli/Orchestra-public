// Guards theme-token use so UI styles consume the shared palette instead of introducing untracked literal colors.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

import { inspectWorkspaceTheme } from "../check-ui-theme.mjs";

test("P10UIHEADERS-01/UI-122/130/159: pane chrome is compact without shrinking prose or touch targets", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  const roster = readFileSync(new URL("../../app/src/ui/team-setup.css", import.meta.url), "utf8");
  assert.deepEqual(inspectWorkspaceTheme(css, roster), []);
  assert.match(css, /--o-type-body:\s*15px;/u);
  assert.match(css, /\.factory-chat__project-identity > strong\s*\{[^}]*font-size:\s*var\(--o-type-ui\);/u);
  assert.match(css, /\.agent-activity-rail--primary \.agent-activity-rail__header \.agent-activity-rail__identity-copy h2\s*\{[^}]*font-size:\s*var\(--o-type-ui\);[^}]*font-weight:\s*600;/u);
  assert.match(css, /\.work-hierarchy__header\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*padding:\s*8px 12px;/u);
  assert.match(css, /\.work-hierarchy__header h1\s*\{\s*margin:\s*0;[^}]*font-size:\s*var\(--o-type-ui\);/u);
  assert.match(css, /\/\* P10UITABSEAM-01[^]*?\.workspace-tabs__bar\s*\{\s*min-height:\s*var\(--o-chat-header-height\);[^}]*padding:\s*4px 7px 0;/u);
  assert.match(css, /\.workspace-tabs__tab\s*\{\s*min-width:\s*0;\s*min-height:\s*34px;/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*:root \{ --o-chat-header-height: 48px; \}\s*\.workspace-tabs__tab \{ min-height: 44px; padding-inline-end: 48px; \}\s*\.workspace-tabs__close \{ top: 0; width: 44px; height: 44px; \}/u);
  for (const regression of [
    css.replace("--o-chat-header-height: 38px;", "--o-chat-header-height: 46px;"),
    css.replace(/(\.agent-activity-rail__header-inner\s*\{[^}]*?)padding: 2px 12px;/u, "$1padding: 6px 14px;"),
  ]) {
    assert.ok(inspectWorkspaceTheme(regression, roster).includes(
      "Project Chat and Agent Chat headers must share compact full-width geometry, elevation, and the active editor canvas color.",
    ));
  }
});

test("P10UX-38/UI-140/155/157: project rows stay centered, theme-bound, touchable and motion-safe", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.factory-recents__popover\.factory-selection-sheet\s*\{[^}]*inset:\s*0;[^}]*margin:\s*auto;[^}]*border-radius:\s*16px;/u);
  assert.match(css, /\.factory-recents__card\s*\{[^}]*border-radius:\s*10px;[^}]*background:\s*var\(--o-bg\);/u);
  assert.match(css, /\.factory-recents__portrait \.factory-agent-face\s*\{[^}]*width:\s*24px;[^}]*height:\s*24px;/u);
  assert.match(css, /\.factory-recents__overflow\s*\{[^}]*border-radius:\s*50%;/u);
  assert.match(css, /\.factory-recents__popover button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*\.factory-recents__popover \.factory-recents__card-actions button\s*\{[^}]*min-height:\s*44px;/u);
  assert.match(css, /\.factory-recents__card, \.factory-recents__portrait\s*\{\s*transition:\s*none;/u);
  assert.doesNotMatch(css, /--recents-bottom/u);
  // P10UX-43/MEM-105: inline confirmation spans the row, wraps scope, and retains touch targets.
  assert.match(css, /\.factory-recents__delete-confirmation\s*\{[^}]*grid-column:\s*1 \/ -1;[^}]*overflow-wrap:\s*anywhere;/u);
  assert.match(css, /\.factory-recents__delete-confirmation footer\s*\{[^}]*flex-wrap:\s*wrap;/u);
  assert.match(css, /\.factory-recents__delete-confirmation button\.is-danger\s*\{[^}]*color:\s*var\(--o-danger\);/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{[^@]*\.factory-recents__delete-confirmation button\s*\{[^}]*min-height:\s*44px;/u);
});

test("P10UIENTRY-01/UI-155/157: Recents pairs each project with its actions and wraps them on narrow screens", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.factory-recents__popover\.factory-selection-sheet\s*\{[^}]*width:\s*min\(620px,/u);
  assert.match(css, /\.factory-recents__card\s*\{[^}]*min-height:\s*66px;[^}]*padding:\s*7px 12px;/u);
  assert.match(css, /\.factory-recents__cards\s*\{[^}]*gap:\s*2px;/u);
  // P10RECENTS-01/NFR-UX-001: fixed shell and neutral header; only the complete list scrolls.
  assert.match(css, /\.factory-recents__popover\.factory-selection-sheet\s*\{[^}]*height:\s*580px;[^}]*max-height:\s*calc\(100dvh - 64px\);/u);
  assert.match(css, /\.factory-recents__popover > \.factory-selection-sheet__header\s*\{[^}]*background:\s*var\(--o-bg\);/u);
  assert.match(css, /\.factory-recents__popover \.factory-selection-sheet__body\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\) auto;[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/u);
  assert.match(css, /\.factory-recents__cards\s*\{[^}]*grid-auto-rows:\s*max-content;[^}]*align-content:\s*start;[^}]*min-height:\s*0;[^}]*overflow-y:\s*scroll;[^}]*scrollbar-gutter:\s*stable;/u);
  assert.match(css, /\.factory-recents__popover button\.factory-recents__select\s*\{[^}]*min-height:\s*24px;/u);
  assert.match(css, /\.factory-recents__identity\s*\{[^}]*flex-wrap:\s*wrap;/u);
  assert.match(css, /\.factory-recents__name\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  assert.match(css, /\.factory-recents__popover \.factory-recents__card-actions button\s*\{[^}]*min-height:\s*34px;/u);
  assert.match(css, /\.factory-recents__popover button\.factory-recents__select\s*\{[^}]*grid-column:\s*1 \/ -1;/u);
  assert.match(css, /\.factory-recents__team\s*\{[^}]*grid-column:\s*1;[^}]*grid-row:\s*2;[^}]*gap:\s*4px;/u);
  assert.match(css, /\.factory-recents__card-actions\s*\{[^}]*grid-column:\s*2;[^}]*grid-row:\s*1 \/ 3;/u);
  assert.match(css, /\.factory-recents__card\[data-current="true"\]\s*\{[^}]*background:\s*var\(--o-surface-soft\);/u);
  assert.match(css, /\.factory-recents__popover button\.factory-recents__resume\s*\{[^}]*background:\s*var\(--o-surface\);[^}]*color:\s*var\(--o-ink\);/u);
  assert.match(css, /\.factory-recents__card:has\(\.factory-recents__select:focus-visible\)\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u);
  // ADR-263 removed the configured Team setup page whose launch button this once guarded.
  assert.doesNotMatch(css, /\.factory-setup--configured/u);
  assert.match(css, /@media \(max-width: 480px\)\s*\{[^@]*\.factory-recents__card-actions\s*\{\s*grid-column:\s*2;\s*grid-row:\s*2;/u);
  assert.match(css, /@media \(max-width: 380px\)\s*\{[^@]*\.factory-recents__card-actions\s*\{\s*grid-column:\s*1;\s*grid-row:\s*3;/u);
});

test("P10UX-36/UI-121/159: file preview cards keep bounded rows, theme contrast and independent Preview controls", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.delivered-files-card\s*\{[^}]*max-width:\s*680px;[^}]*border:\s*1px solid var\(--o-shell-line\);[^}]*border-radius:\s*14px;[^}]*background:\s*var\(--o-surface\);/u);
  assert.match(css, /\.delivered-files-card__open\s*\{[^}]*flex:\s*0 0 auto;[^}]*min-height:\s*32px;[^}]*background:\s*var\(--o-control-surface\);/u);
  assert.match(css, /\.delivered-files-card__files\[hidden\]\s*\{\s*display:\s*none;/u);
  assert.match(css, /\.delivered-files-card__files code\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/u);
  assert.match(css, /\.delivered-files-card button:focus-visible\s*\{\s*outline:\s*2px solid var\(--o-focus\);/u);
  assert.doesNotMatch(css, /\.delivered-files-card__open\s*\{[^}]*grid-column:/u);
});

test("P10UX-35/NFR-UX-001: project load fallback uses shared contrast tokens and wrapping controls", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  for (const selector of ["\\.foundation", "\\.foundation__card", "\\.foundation__card h1"]) {
    assert.match(css, new RegExp(`${selector}\\s*\\{[^}]*color:\\s*var\\(--o-ink\\);`, "u"));
  }
  assert.match(css, /\.foundation__card\s*\{[^}]*background:\s*var\(--o-surface\);/u);
  assert.match(css, /\.foundation__diagnostic\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  assert.match(css, /\.foundation__actions\s*\{[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*0\.75rem;/u);
  assert.match(css, /\.foundation__actions button\s*\{[^}]*min-height:\s*40px;[^}]*color:\s*var\(--o-ink\);/u);
});

test("P10UX-29/UI-152/155: working avatars have an orbit, bounded bounce, and glow", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.agent-status-avatar--working::before\s*\{[^}]*box-shadow:[^;]+;[^}]*animation:\s*agent-working-glow 2\.2s ease-in-out infinite;/u);
  assert.match(css, /\.agent-status-avatar--working::after\s*\{[^}]*border-top-color:\s*var\(--agent-status-color\);[^}]*animation:\s*agent-working-orbit 1\.4s linear infinite;/u);
  assert.match(css, /\.agent-status-avatar--working > \.factory-agent-face\s*\{\s*animation:\s*agent-working-bounce 2\.2s ease-in-out infinite;\s*\}/u);
  assert.match(css, /@keyframes agent-working-bounce\s*\{\s*0%, 100%\s*\{\s*transform:\s*translateY\(0\);\s*\}\s*40%\s*\{\s*transform:\s*translateY\(-2px\);\s*\}\s*65%\s*\{\s*transform:\s*translateY\(0\.5px\);\s*\}\s*\}/u);
  assert.doesNotMatch(css, /\.agent-status-avatar--(?:ready|warning|failed|unavailable)[^{]*\{[^}]*animation:\s*agent-working-/u);
});

test("P10UX-29/UI-155: reduced motion stops every working animation and retains static cues", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  const workingStyles = css.slice(css.indexOf("/* P10UX-29"));
  const reducedMotion = workingStyles.slice(workingStyles.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reducedMotion, /\.agent-status-avatar--working::before\s*\{\s*animation:\s*none;\s*opacity:\s*0\.34;\s*transform:\s*scale\(1\.14\);/u);
  assert.match(reducedMotion, /\.agent-status-avatar--working::after,\s*\.agent-status-avatar--working > \.factory-agent-face\s*\{\s*animation:\s*none;\s*transform:\s*none;/u);
  // P10UIMARKUP-08/UI-121/162: transient observations are compact, token-bound and motion-safe.
  assert.match(css, /\.team-activity-status\s*\{[^}]*width:\s*min\(820px, calc\(100% - 40px\)\);[^}]*color:\s*var\(--o-ink-muted\);/u);
  assert.match(css, /\.team-activity-status__item\s*\{[^}]*animation:\s*team-activity-status-enter 180ms ease-out both;/u);
  // ADR-348: a working observation shows the progress line's accent spinner.
  assert.match(css, /\.team-activity-status__item--working \.team-activity-status__indicator\s*\{[^}]*color:\s*var\(--o-accent\);/u);
  assert.match(css, /\.team-activity-status__item--working \.team-activity-status__indicator::before\s*\{[^}]*border-top-color:\s*currentColor;[^}]*animation:\s*chat-progress-spin 900ms linear infinite;/u);
  for (const [state, token] of [["succeeded", "positive"], ["failed", "danger"]]) {
    const rule = css.match(new RegExp(`\\.team-activity-status__item--${state} \\.team-activity-status__indicator\\s*\\{([^}]+)\\}`, "u"))?.[1];
    assert.ok(rule);
    assert.match(rule, new RegExp(`color:\\s*var\\(--o-${token}\\);`, "u"));
    assert.doesNotMatch(rule, /animation:/u, "terminal observations never gain a repeating motion");
  }
  assert.match(css, /\.team-activity-status__label\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*-webkit-line-clamp:\s*2;/u);
  assert.match(css, /\.team-activity-status__agent:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*\.team-activity-status__agent,\s*\.factory-chat__live-activity-option\s*\{\s*min-height:\s*44px;/u);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.team-activity-status__item,\s*\.team-activity-status__item--working \.team-activity-status__indicator::before\s*\{\s*animation:\s*none;/u);
  assert.match(css, /\.agent-work-narrative__tool-privacy-note\s*\{[^}]*color:\s*var\(--o-ink-muted\);/u);
});

test("P10UX-27: dependency details shrink to their pane and search owns only one surface", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.settings-runtime-dependencies\s*\{[^}]*container-type:\s*inline-size;/u);
  assert.match(css, /\.settings-runtime-dependencies__list > div\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 1fr\);/u);
  assert.doesNotMatch(css, /grid-template-columns:\s*minmax\(180px, 1fr\) minmax\(150px, auto\)/u);
  assert.match(css, /\.factory-dialog\.factory-settings \.factory-settings__search input\s*\{[^}]*border:\s*0;[^}]*box-shadow:\s*none;[^}]*background:\s*transparent;/u);
});

test("P10UX-26/31: provider bubbles retain compact, keyboard-visible disclosure geometry", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  assert.match(css, /\.factory-settings__provider-list\s*\{[^}]*gap:\s*10px;/u);
  assert.match(css, /\.factory-settings__provider-card-heading\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto 14px;[^}]*min-height:\s*48px;/u);
  assert.match(css, /\.factory-settings__provider-card-heading:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/u);
  assert.doesNotMatch(css, /\.factory-settings__provider-card\s*\{[^}]*padding:/u);
});

test("P10UX-24: application surfaces derive from one theme palette", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  for (const [surface, base] of [["shell", "nav"], ["work-surface", "bg"], ["header-surface", "surface-soft"], ["selected-surface", "accent-soft"], ["shell-line", "line"]]) {
    const definitions = [...css.matchAll(new RegExp(`--o-${surface}:\\s*([^;]+);`, "g"))].map((match) => match[1]);
    assert.deepEqual(definitions, [`var(--o-${base})`], `${surface} must follow the shared appearance`);
  }
  assert.match(css, /\.eyebrow\s*\{[^}]*color:\s*var\(--o-accent-strong\);/u);
  assert.doesNotMatch(css, /color:\s*#82d5ff\s*!important/u);
});

test("P10UX-24/31: native bubble inputs, bounded dialogs, and pane-local layout remain explicit", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8");
  // Exercise the visible composer in the app's stylesheet order, including the workspace overrides.
  const appearance = readFileSync(new URL("../../app/src/ui/workspace-appearance.css", import.meta.url), "utf8");
  assert.match(appearance, /\.factory-workspace \.factory-chat__composer:focus-within\s*\{[^}]*var\(--o-focus\)/u);
  const palette = (block) => Object.fromEntries([...block.matchAll(/(--o-[a-z-]+):\s*(#[\da-f]+);/gu)]
    .map((match) => [match[1], match[2]]));
  const light = palette(css.match(/:root\s*\{([^}]+)\}/u)[1]);
  const dark = { ...light, ...palette(css.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/u)[1]) };
  const aliases = { "--factory-panel": "--o-surface", "--factory-ink": "--o-ink",
    "--factory-muted": "--o-ink-muted", "--factory-accent": "--o-accent", "--factory-line-strong": "--o-line-strong" };
  for (const [alias, token] of Object.entries(aliases)) assert.ok(css.includes(`${alias}: var(${token});`));

  const rgb = (hex) => `rgb(${[1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16)).join(", ")})`;
  for (const [theme, values] of [["light", light], ["dark", dark]]) {
    // jsdom cannot resolve custom properties. Substitute palette colours while preserving the selectors and cascade.
    const workspaceAliases = { ...aliases, "--factory-muted": "--o-reading-muted" };
    const resolved = `${css}\n${appearance}`.replace(/var\((--[\w-]+)\)/gu,
      (expression, token) => values[workspaceAliases[token] ?? token] ?? expression);
    const dom = new JSDOM(`<html data-theme="${theme}"><head><style>${resolved}</style></head><body class="factory-workspace">
      <form class="factory-chat__composer"><div class="factory-chat__composer-row">
      <button type="button" class="factory-chat__attach-button" aria-label="Attach files"></button>
      <div class="agent-mention-composer"><div class="agent-mention-composer__overlay" aria-hidden="true">@Agent</div>
        <textarea rows="1" aria-label="Message"></textarea><div class="agent-mention-composer__choices" role="listbox">
          <button type="button" role="option" aria-selected="true"><strong>Agent</strong><small>Engineer</small></button>
        </div></div><div class="factory-chat__tools"></div>
      <button type="submit" class="factory-chat__send-button" aria-label="Send"></button></div></form></body></html>`);
    try {
      const { document, getComputedStyle } = dom.window;
      const styleOf = (selector) => getComputedStyle(document.querySelector(selector));
      assert.equal(styleOf(".factory-chat__composer").display, "grid");
      assert.equal(styleOf(".factory-chat__attach-button").color, rgb(values["--o-reading-muted"]));
      assert.equal(styleOf(".factory-chat__tools").flexWrap, "wrap");
      const choices = styleOf('[role="listbox"]');
      assert.match(css, /\.agent-mention-composer__choices\s*\{[^}]*width:\s*min\(360px, 100%\);/u);
      assert.equal(choices.maxHeight, "240px");
      assert.equal(choices.overflow, "auto");
      assert.equal(choices.backgroundColor, rgb(values["--o-surface"]), `${theme}: mention choices surface`);
      assert.equal(styleOf('[role="option"]').color, rgb(values["--o-ink"]), `${theme}: readable mention choices`);
      const send = document.querySelector('button[type="submit"]');
      assert.equal(getComputedStyle(send).display, "inline-flex");
      assert.equal(getComputedStyle(send).backgroundColor, rgb(values["--o-accent"]), `${theme}: enabled Send`);
      assert.equal(getComputedStyle(send).color, rgb(values["--o-bg"]));
      send.disabled = true;
      assert.equal(getComputedStyle(send).backgroundColor, rgb(values["--o-surface-soft"]), `${theme}: disabled Send`);
      assert.equal(getComputedStyle(send).color, rgb(values["--o-ink-muted"]));
      assert.equal(getComputedStyle(send).cursor, "not-allowed");
    } finally { dom.window.close(); }
  }
  // UI-159/160: pending/error Code canvases match source without affecting contextual/media previews.
  const codeCss = readFileSync(new URL("../../app/src/ui/project-code-workspace.css", import.meta.url), "utf8");
  const pendingCanvas = codeCss.match(/\.project-code-workspace > \.workspace-tabs > \.workspace-tabs__body:has\(> \.workspace-tabs__state\)\s*\{([^}]+)\}/u)?.[1];
  assert.ok(pendingCanvas);
  const editorCss = readFileSync(new URL("../../app/src/ui/project-code-editor.css", import.meta.url), "utf8");
  const editorCanvas = editorCss.match(/\.project-code-editor \.cm-editor\s*\{([^}]+)\}/u)?.[1];
  assert.match(editorCanvas, /background:\s*var\(--code-bg\);/u);
  assert.match(pendingCanvas, /background:\s*var\(--code-bg\);/u);
  assert.match(pendingCanvas, /--factory-muted:\s*var\(--code-muted\);/u);
  assert.match(pendingCanvas, /--factory-ink:\s*var\(--code-ink\);/u);
  assert.match(pendingCanvas, /--factory-red:\s*var\(--code-error\);/u);
  assert.match(pendingCanvas, /color-scheme:\s*var\(--code-scheme\);/u);
  assert.match(codeCss, /\.project-code-workspace\s*\{[^}]*--code-scheme:\s*light;[^}]*--code-bg:\s*#ffffff;/u);
  assert.match(codeCss, /:root\[data-theme="dark"\] \.project-code-workspace\s*\{[^}]*--code-scheme:\s*dark;[^}]*--code-bg:\s*#171719;/u);
  // P10UISETTINGS-03/NFR-UX-001/002: refinements stay scoped, responsive and keyboard-visible.
  const panelStyles = readFileSync(new URL("../../app/src/ui/settings-panels.css", import.meta.url), "utf8");
  for (const [, selector] of panelStyles.replace(/\/\*[\s\S]*?\*\//gu, "").matchAll(/([^{}]+)\{/gu)) {
    // The model browser, API setup and endpoint controls have their own component scopes.
    // Animation steps are not element selectors.
    const normalized = selector.trim();
    if (normalized.startsWith("@") || /^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/u.test(normalized)) continue;
    assert.ok(selector.includes(".factory-settings--refined") ||
      /^\.factory-(?:openrouter-browser(?:__[\w-]+)?|endpoint-location)\b/u.test(normalized) ||
      /^\.factory-settings__(?:api-steps|api-step-(?:mark|text)|endpoint-(?:place|models|actions)|provider-(?:header|selection-actions|models|title|badges|new))\b/u.test(normalized) ||
      normalized.startsWith('.factory-settings__provider-card[data-new="true"]'), normalized);
  }
  assert.match(panelStyles, /@container settings-provider \(max-width: 460px\)/u);
  assert.match(panelStyles, /@media \(pointer: coarse\)/u);
  assert.match(panelStyles, /summary:not\(\.factory-settings__provider-card-heading\)/u);
  assert.match(panelStyles, /input:not\(\[type="checkbox"\], \[type="radio"\]\), select, textarea\) \{ min-height: 44px;/u);
  assert.match(panelStyles, /outline: 2px solid var\(--o-focus\)/u);
  assert.match(panelStyles, /\.factory-settings__provider-card-heading\s*\{\s*min-height: 48px;/u);
  // P10UISETTINGS-01: a scoped modal workspace retains narrow-screen, focus and motion alternatives.
  const settingsStyles = readFileSync(new URL("../../app/src/ui/settings-workspace.css", import.meta.url), "utf8");
  assert.match(settingsStyles, /\.factory-selection-sheet\.factory-settings-sheet\s*\{[^}]*height: calc\(100dvh - var\(--o-window-bar-height, 0px\)\);/u);
  assert.match(settingsStyles, /\.factory-selection-sheet\.factory-settings-sheet \.factory-dialog\.factory-settings\.factory-settings--refined\s*\{[^}]*max-height: none;/u);
  assert.match(settingsStyles, /\.factory-settings__theme-card:has\(input:focus-visible\)\s*\{[^}]*outline: 2px solid var\(--o-focus\);/u);
  assert.match(settingsStyles, /\.factory-settings__theme-caption small\s*\{[^}]*white-space: normal;[^}]*overflow: visible;/u);
  assert.match(settingsStyles, /@media \(max-width: 380px\)\s*\{[^@]*grid-template-columns: minmax\(0, 1fr\);/u);
  assert.match(settingsStyles, /@media \(pointer: coarse\)\s*\{[^@]*min-height: 44px;/u);
  assert.match(settingsStyles, /@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*transition: none;/u);
  // P10UX-45: MCP use stays compact and legible with keyboard/touch disclosure.
  assert.match(css, /\.agent-work-narrative__tool > summary:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-accent\);/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*\.agent-work-narrative__tool > summary\s*\{\s*min-height:\s*44px;/u);
  assert.match(css, /\.agent-activity-rail--primary \.agent-work-narrative__stream-entry:has\(> \.agent-work-narrative__note--toolActivity\)\s*\{\s*margin-top:\s*0;/u);
  assert.match(css, /\.agent-activity-rail--primary \.agent-work-narrative__note--toolActivity \.agent-work-narrative__tool\s*\{\s*font-size:\s*var\(--o-type-ui\);/u);
  assert.match(css, /\.agent-work-narrative__tool-label\s*\{\s*min-width:\s*0;\s*overflow-wrap:\s*anywhere;/u);
  // Group expansion and failure styling must not leak into successful collapsed children.
  assert.match(css, /\.agent-work-narrative__tool\[open\] > summary > \.agent-work-narrative__tool-disclosure\s*\{/u);
  // A failed call reads in the default text color; only its note says what failed.
  assert.doesNotMatch(css, /\.agent-work-narrative__tool--failed[^{]*\{[^}]*color:\s*var\(--factory-red\)/u);
  assert.doesNotMatch(css, /\.agent-work-narrative__tool(?:\[open\]|--failed|--working) \.agent-work-narrative__tool-/u);
  assert.match(css, /\.agent-work-narrative__tool-group-calls\s*\{[^}]*border-left:\s*1px solid var\(--o-line-strong\);[^}]*list-style:\s*none;/u);
  assert.match(css, /\.factory-settings__provider-models input\[type="checkbox"\],[^{]*\{[^}]*position:\s*absolute;[^}]*width:\s*1px;[^}]*height:\s*1px;[^}]*clip-path:\s*inset\(50%\);/u);
  assert.match(css, /\.factory-settings__provider-models \.factory-settings__provider-model-option\s*\{[^}]*min-height:\s*44px;/u);
  assert.match(css, /\.factory-dialog\s*\{[^}]*max-height:\s*calc\(100dvh - 48px\);[^}]*overflow-y:\s*auto;/u);
  assert.match(css, /\.workspace-tabs\s*\{[^}]*container-type:\s*inline-size;/u);
  // P10UITABSEAM-01/UI-159/160: Code and contextual tabs share a flush panel edge.
  const tabSeamRules = css.slice(css.indexOf("/* P10UITABSEAM-01/UI-159:"));
  assert.match(tabSeamRules, /\.workspace-tabs__bar\s*\{[^}]*align-items:\s*stretch;[^}]*padding:\s*4px 7px 0;[^}]*border-bottom:\s*0;[^}]*box-shadow:\s*none;/u);
  assert.match(tabSeamRules, /:root\[data-theme="dark"\] \.workspace-tabs__bar\s*\{[^}]*box-shadow:\s*none;/u);
  assert.match(tabSeamRules, /\.workspace-tabs__tab-wrap,[^}]*\{[^}]*margin-block:\s*0;[^}]*border-radius:\s*6px 6px 0 0;/u);
  assert.match(tabSeamRules, /\.workspace-tabs__tab\s*\{[^}]*min-width:\s*0;[^}]*min-height:\s*34px;[^}]*border-radius:\s*6px 6px 0 0;/u);
  assert.match(tabSeamRules, /\.workspace-tabs__tab:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/u);
  assert.match(css, /\.workspace-tabs__strip\s*\{[^}]*min-width:\s*0;[^}]*overflow-x:\s*auto;/u);
  // P10BROWSERPLUS-01/UI-159/161: fixed plus slot, theme tokens and touch/keyboard access.
  const browserStartStyles = readFileSync(new URL("../../app/src/ui/workspace-browser-start.css", import.meta.url), "utf8");
  assert.match(browserStartStyles, /\.workspace-new-browser:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u);
  assert.match(browserStartStyles, /\.workspace-browser-start\[hidden\]\s*\{\s*display:\s*none;/u);
  // P10BROWSERBAR-02/UI-159/160/161: the shared form owns the surface; its input must reveal it.
  const browserAddressThemeRules = [
    /\.workspace-browser-toolbar\s*\{[^}]*background:\s*var\(--o-surface-soft\);/u,
    /\.workspace-browser-toolbar form\s*\{[^}]*min-width:\s*0;[^}]*border:\s*1px solid var\(--o-line-strong\);[^}]*background:\s*var\(--o-surface\);/u,
    /\.workspace-browser-toolbar input\s*\{[^}]*min-width:\s*0;[^}]*background:\s*transparent;[^}]*color:\s*var\(--o-ink\);/u,
    /\.workspace-browser-toolbar form:focus-within\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u,
    /\.workspace-browser-toolbar button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u,
  ];

  const assertBrowserAddressTheme = (styles) => browserAddressThemeRules.forEach((rule) => assert.match(styles, rule));
  assertBrowserAddressTheme(browserStartStyles);
  for (const regression of [
    browserStartStyles.replace("background: var(--o-surface);", "background: #ffffff;"),
    browserStartStyles.replace("border: 1px solid var(--o-line-strong);", "border: 1px solid transparent;"),
    browserStartStyles.replace("background: transparent; color: var(--o-ink);", "background: #ffffff; color: var(--o-ink);"),
    browserStartStyles.replace("color: var(--o-ink); font: inherit;", "color: #ffffff; font: inherit;"),
    browserStartStyles.replace(/(\.workspace-browser-toolbar form:focus-within\s*\{[^}]*?)outline: 2px solid var\(--o-focus\);/u, "$1outline: none;"),
  ]) {
    assert.notEqual(regression, browserStartStyles);
    assert.throws(() => assertBrowserAddressTheme(regression), { code: "ERR_ASSERTION" });
  }
  assert.match(browserStartStyles, /@media \(pointer: coarse\)\s*\{[^@]*\.workspace-new-browser\s*\{[^}]*flex-basis:\s*44px;[^}]*width:\s*44px;[^}]*min-height:\s*44px;/u);
  assert.match(css, /@container \(max-width: 600px\)\s*\{\s*\.memory-inspector__header\s*\{[^}]*flex-direction:\s*column;/u);
  assert.match(css, /\.factory-dialog\.factory-settings\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\);/u);
  assert.doesNotMatch(css, /min-width:\s*900px/u);
  // P10UX-44: menus retain workspace height, bounded popups, shared contrast and touch targets.
  assert.match(css, /\.application-shell\s*\{[^}]*flex-direction:\s*column;[^}]*height:\s*100dvh;/u);
  assert.match(css, /\.application-menu-bar\s*\{[^}]*background:\s*var\(--o-nav\);[^}]*color:\s*var\(--o-ink\);/u);
  assert.match(css, /\.application-menu-bar__popup\s*\{[^}]*max-width:\s*calc\(100vw - 16px\);/u);
  assert.match(css, /\.application-menu-bar button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--o-focus\);/u);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*[^{}]*\.application-menu-bar__popup > button\s*(?:,\s*[^{}]+)?\{[^}]*min-height:\s*44px;/u);
});

const graphiteRoot = `:root {
  color-scheme: only light;
  --o-bg: #ffffff;
  --o-ink: #20211f;
  --o-accent: #292a27;
  --o-focus: #52564f;
}`;

test("UI-157: desktop palettes preserve the same chat typography and spacing", () => {
  const entry = readFileSync(new URL("../../app/src/main.tsx", import.meta.url), "utf8");
  assert.match(entry, /import "\.\/ui\/workspace-appearance\.css";\s*import "\.\/ui\/workspace-palettes\.css";/u);
  const palettes = readFileSync(new URL("../../app/src/ui/workspace-palettes.css", import.meta.url), "utf8");
  assert.match(palettes, /:root\[data-palette="graphite"\]\s*\{[^}]*--graphite-rail:\s*#242523;[^}]*\.factory-rail\s*\{\s*background:\s*var\(--graphite-rail\);/u);
  assert.match(palettes, /:root\[data-palette="paper"\]\s*\{[^}]*--o-reading-bg:\s*#fcfaf5;/u);
  const appearance = readFileSync(new URL("../../app/src/ui/workspace-appearance.css", import.meta.url), "utf8");
  assert.match(appearance, /\.factory-message \.conversation-markdown\s*\{[^}]*font-family: var\(--o-font-text\);[^}]*font-size: var\(--o-type-chat\);[^}]*line-height: var\(--o-leading-chat\);/u);
  assert.doesNotMatch(palettes, /(?:\.conversation-markdown|\.agent-work-narrative__visible-output pre)\s*\{[^}]*(?:font(?:-size|-family)?|line-height):/u);
  assert.match(appearance, /\.factory-chat__timeline > li \+ li\s*\{\s*margin-top: 16px;/u);
  assert.match(appearance, /\.factory-chat__timeline > li \+ \.factory-chat__timeline-item--delivery\s*\{\s*margin-top: 6px;/u);
});

test("Graphite defaults cannot be supplied by a swatch or another palette", () => {
  for (const [name, value, wrong] of [
    ["color-scheme", "only light", "dark"],
    ["--o-bg", "#ffffff", "#fafafa"],
    ["--o-ink", "#20211f", "#aabbcc"],
    ["--o-accent", "#292a27", "#0969da"],
    ["--o-focus", "#52564f", "#292a27"],
  ]) {
    const changed = graphiteRoot.replace(value, wrong);
    const failures = inspectWorkspaceTheme(`
      ${changed}
      :root[data-palette="paper"] { ${name}: ${value}; }
      .preview { ${name}: ${value}; }
    `);
    assert.ok(failures.includes(`Graphite requires ${value} for ${name} in the default palette.`));
  }
});

const darkRoot = `:root[data-theme="dark"] {
  color-scheme: dark;
  --o-reading-bg: #1b1d23;
  --o-reading-rail: #101116;
  --o-reading-ink: #ebedf3;
  --o-reading-muted: #a7adbe;
  --o-reading-selected: #333449;
  --o-reading-line: #343842;
  --o-bg: #14161b;
  --o-nav: #171920;
  --o-surface: #20232b;
  --o-surface-soft: #2b2f3a;
  --o-ink: #eff1f6;
  --o-ink-muted: #aab1c1;
  --o-rail-ink: #e1e4ee;
  --o-rail-ink-muted: #a0a6b6;
  --o-line: #393e4a;
  --o-line-strong: #626b80;
  --o-accent: #b3acff;
  --o-accent-strong: #c9c4ff;
  --o-accent-soft: #363455;
  --o-focus: #b9caff;
}`;

test("UI-157: Dark accepts a different readable accent and guards text, focus and pane hierarchy", () => {
  const css = readFileSync(new URL("../../app/src/ui/orchestra.css", import.meta.url), "utf8") + "\n" + darkRoot;
  const roster = readFileSync(new URL("../../app/src/ui/team-setup.css", import.meta.url), "utf8");
  const change = (name, value) => css + `\n:root[data-theme="dark"] { --o-${name}: ${value}; }`;
  const blue = change("accent", "#80b6ee") + '\n:root[data-theme="dark"] { --o-accent-strong: #bbdaff; }';
  assert.deepEqual(inspectWorkspaceTheme(blue, roster), []);
  for (const [name, value, against] of [
    ["ink-muted", "#777777", "surface"],
    ["reading-muted", "#595959", "reading-bg"],
    ["rail-ink-muted", "#6e7681", "reading-rail"],
    ["rail-ink", "#a0a6b6", "rail-ink-muted"],
    ["focus", "#484952", "surface-soft"],
    ["accent", "#373849", "accent-soft"],
    ["reading-bg", "#111217", "reading-rail"],
    ["reading-selected", "#16171e", "reading-rail"],
    ["surface-soft", "#21232a", "surface"],
    ["line-strong", "#393e4a", "line"],
  ]) {
    const failures = inspectWorkspaceTheme(change(name, value), roster);
    assert.ok(failures.some(message => message.includes(`--o-${name} must be lighter than --o-${against} `)), name);
  }
});

test("UI-157: Dark requires its own scheme and opaque tokens, independent of light and preview colors", () => {
  const dark = darkRoot.replace("color-scheme: dark;", "color-scheme: light;")
    .replace("--o-focus: #b9caff;", "/* --o-focus: #b9caff; */")
    .replace("--o-rail-ink: #e1e4ee;", "--o-rail-ink: #e1e4ee44;");
  const failures = inspectWorkspaceTheme(`${graphiteRoot}\n${dark}\n.preview { --o-focus: #b9caff; }`);
  assert.ok(failures.includes("Dark requires an explicit dark color-scheme."));
  assert.ok(failures.includes("Dark requires an opaque hex color for --o-focus."));
  assert.ok(failures.includes("Dark requires an opaque hex color for --o-rail-ink."));
});

test("the approved Graphite workspace passes", () => {
  assert.deepEqual(
    inspectWorkspaceTheme(`
      ${graphiteRoot}
      ${darkRoot}
      .factory-rail {
        height: 100%;
        margin: 0;
        border-right: 1px solid #ddd;
        border-radius: 0;
        box-shadow: none;
        backdrop-filter: blur(22px);
      }
      .agent-activity-rail--primary .agent-work-narrative__stream-shell {
        max-width: 980px;
        flex: 0 1 980px;
      }
      .agent-activity-rail--primary .agent-output-files {
        width: min(calc(100% - 40px), 912px);
        margin: 0 auto 18px;
      }
      /* P8-103 professional editor visual system. */
      .workspace-tabs {
        border-radius: 0;
        box-shadow: none;
      }
      .team-setup__roster {
        border: 1px solid var(--o-line);
        border-radius: 10px;
        background: var(--o-surface);
      }
      /* P8-104 professional dark theme. */
      .factory-settings__appearance {
        border-radius: 5px;
        background: var(--o-nav);
      }
      /* P8-105 flat conversation and live-output streams. */
      .factory-message--team > div,
      .factory-message--manager > div {
        border: 0;
        border-bottom: 1px solid var(--o-line);
        border-radius: 0;
        background: transparent;
        box-shadow: none;
      }
      /* P8-107 human message bubble. */
      .factory-message--human {
        border: 1px solid var(--o-line);
        border-radius: 18px;
        background: color-mix(in srgb, var(--o-nav) 88%, var(--o-surface));
        box-shadow: none;
      }
      :root[data-theme="dark"] .factory-message--human {
        background: #21262d;
      }
      /* P8-109 readable Project Chat rhythm. */
      .factory-chat__timeline > li + li {
        margin-top: 16px;
      }
      .factory-chat__timeline > li.factory-chat__timeline-item--continuation {
        margin-top: 6px;
      }
      .factory-chat__timeline > li.factory-chat__timeline-item--human {
        padding-block: 4px;
      }
      /* P8-110 character choices use the active editor palette. */
      :root[data-theme="dark"] .factory-character-picker button {
        background: var(--o-nav);
        color: var(--o-ink);
      }
      :root[data-theme="dark"] .factory-character-picker button[aria-pressed="true"] {
        background: color-mix(in srgb, var(--o-accent-soft) 42%, var(--o-nav));
      }
      /* UI-121/162, ADR-162: transient observations, never a persistent chat message. */
      .team-activity-status {
        width: min(820px, calc(100% - 40px));
        min-height: 40px;
        margin: 0 auto 6px;
      }
      .team-activity-status__item {
        min-height: 40px;
        display: flex;
      }
      /* P8-112 relaxed Project Chat rhythm. */
      .factory-chat__timeline {
        padding-block: 22px 36px;
      }
      .factory-chat__timeline > li + li {
        margin-top: 24px;
      }
      .factory-chat__timeline > li.factory-chat__timeline-item--continuation {
        margin-top: 12px;
      }
      .factory-message--team > div,
      .factory-message--manager > div {
        padding-bottom: 20px;
      }
      /* P9-20 neutral professional startup shell. */
      .service-startup {
        color: var(--o-ink);
        background: var(--o-surface-soft);
      }
      .service-startup__card {
        border: 1px solid var(--o-line);
        border-radius: 1rem;
        background: var(--o-surface);
      }
      .service-startup__mark {
        background: linear-gradient(145deg, var(--o-accent), var(--o-accent-strong));
      }
      /* P10-08 cohesive editor shell. */
      :root {
        --o-sidebar-glass: rgb(235 242 239 / 78%);
      }
      .factory-rail,
      :root[data-theme="dark"] .factory-rail {
        background: var(--o-sidebar-glass);
        backdrop-filter: blur(26px) saturate(128%);
      }
      .agent-token-stream__body > li {
        border-radius: 0;
        background: transparent;
      }
      .agent-work-narrative__stream-entry + .agent-work-narrative__stream-entry,
      .factory-message--team > div,
      .factory-message--manager > div {
        border-color: var(--o-shell-line);
      }
      /* P10UX-17 dark rail contrast hierarchy. */
      .factory-rail__channels button,
      .factory-rail__agent-select {
        color: var(--o-rail-ink);
      }
      .factory-rail > h2,
      .factory-rail__agents > h2 {
        color: var(--o-rail-ink-muted);
      }
      .agent-status-avatar--ready {
        --agent-status-color: #2da66f;
      }
      .agent-status-avatar--warning {
        --agent-status-color: #d98b25;
        --agent-status-pulse-duration: 2.4s;
      }
      .agent-status-avatar--failed {
        --agent-status-color: #e5484d;
        --agent-status-pulse-duration: 1.25s;
      }
      .agent-status-avatar--working {
        --agent-status-color: #2da66f;
        --agent-status-pulse-duration: 1.8s;
      }
      .agent-status-avatar--warning::before,
      .agent-status-avatar--failed::before,
      .agent-status-avatar--working::before {
        animation: agent-status-avatar-pulse var(--agent-status-pulse-duration) ease-out infinite;
      }
      @media (prefers-reduced-motion: reduce) {
        .agent-status-avatar--warning::before,
        .agent-status-avatar--failed::before,
        .agent-status-avatar--working::before {
          animation: none;
        }
      }
      .agent-work-narrative__note,
      .agent-work-narrative__note--modelOutput,
      .agent-work-narrative__note--workNote,
      .agent-work-narrative__note--publicCommentary,
      .agent-work-narrative__note--toolActivity,
      .agent-work-narrative__stream-entry.is-live .agent-work-narrative__note {
        border: 0;
        border-radius: 0;
        background: transparent;
        box-shadow: none;
      }
      /* P10UX-12 compact, aligned chat headers. */
      :root {
        --o-chat-header-height: 38px;
        --o-chat-header-shadow: 0 3px 10px rgb(0 0 0 / 12%);
      }
      .factory-chat__project-header--workspace {
        min-height: var(--o-chat-header-height);
        background: var(--o-bg);
        box-shadow: var(--o-chat-header-shadow);
      }
      .agent-activity-rail__header,
      .agent-activity-rail--primary .agent-activity-rail__header {
        min-height: var(--o-chat-header-height);
        background: var(--o-bg);
        box-shadow: var(--o-chat-header-shadow);
      }
      .agent-activity-rail__header-inner {
        width: 100%;
        min-height: var(--o-chat-header-height);
        margin-inline: 0;
        padding: 2px 12px;
      }
    `),
    [],
  );
});

test("misaligned Project Chat and Agent Chat headers fail", () => {
  const failures = inspectWorkspaceTheme(`
    /* P10UX-12 compact, aligned chat headers. */
    :root {
      --o-chat-header-height: 64px;
      --o-chat-header-shadow: none;
    }
    .factory-chat__project-header--workspace {
      min-height: 46px;
      background: var(--o-bg);
      box-shadow: none;
    }
    .agent-activity-rail__header-inner {
      width: min(100%, 860px);
      min-height: 64px;
      margin-inline: auto;
      padding: 9px 20px;
    }
  `);
  assert.ok(
    failures.includes(
      "Project Chat and Agent Chat headers must share compact full-width geometry, elevation, and the active editor canvas color.",
    ),
  );
});

test("dim dark navigation text fails", () => {
  const failures = inspectWorkspaceTheme(`
    :root[data-theme="dark"] {
      --o-rail-ink: #8b949e;
      --o-rail-ink-muted: #6e7681;
    }
    /* P10UX-17 dark rail contrast hierarchy. */
    .factory-rail__channels button,
    .factory-rail__agent-select {
      color: var(--o-ink-muted);
    }
    .factory-rail > h2,
    .factory-rail__agents > h2 {
      color: var(--o-ink-muted);
    }
  `);
  assert.ok(
    failures.includes(
      "Dark navigation destinations and metadata must retain their brighter rail-specific contrast hierarchy.",
    ),
  );
});

test("an incomplete agent lifecycle palette fails", () => {
  const failures = inspectWorkspaceTheme(`
    /* P10-08 agent status avatars. */
    .agent-status-avatar--ready { --agent-status-color: green; }
    .agent-status-avatar--working { --agent-status-color: blue; }
  `);
  assert.ok(
    failures.includes(
      "Agent avatars must retain calm green ready, pulsing orange warning, urgent red failed, and pulsing green working halos with reduced-motion support.",
    ),
  );
});

test("unbounded primary live-output surfaces fail", () => {
  const failures = inspectWorkspaceTheme(`
    ${graphiteRoot}
    .factory-rail {
      height: 100%;
      margin: 0;
      border-right: 1px solid #ddd;
      border-radius: 0;
      box-shadow: none;
      backdrop-filter: blur(22px);
    }
    .agent-activity-rail--primary .agent-work-narrative__stream-shell,
    .agent-activity-rail--primary .agent-token-stream {
      max-width: none;
      flex: 1 1 auto;
    }
    .agent-activity-rail--primary .agent-output-files {
      width: 100%;
      margin: 0;
    }
    /* P8-103 professional editor visual system. */
    .workspace-tabs { border-radius: 0; box-shadow: none; }
    .team-setup__roster { border: 1px solid var(--o-line); border-radius: 10px; background: var(--o-surface); }
  `);
  assert.ok(
    failures.includes(
      "The unified primary live-output stream must use one non-growing 980-pixel column.",
    ),
  );
  assert.ok(
    failures.includes(
      "The generated-output disclosure must align with the primary live-output column.",
    ),
  );
});

test("a floating navigation rail fails", () => {
  const failures = inspectWorkspaceTheme(`
    ${graphiteRoot}
    .factory-rail {
      height: calc(100% - 16px);
      margin: 8px;
      border-radius: 16px;
      backdrop-filter: blur(22px);
    }
    /* P8-103 professional editor visual system. */
    .workspace-tabs { border-radius: 0; box-shadow: none; }
    .team-setup__roster { border: 1px solid var(--o-line); border-radius: 10px; background: var(--o-surface); }
  `);
  assert.ok(
    failures.includes(
      "The navigation rail must remain a continuous full-height frosted surface.",
    ),
  );
});

test("roster panels retain a flat surface with the live editor palette", () => {
  const panel = ".team-setup__roster { border: 1px solid var(--o-line); border-radius: 10px; background: var(--o-surface); }";
  const warning = "Team configuration must use compact, non-floating editor panels.";
  assert.ok(!inspectWorkspaceTheme("", panel).includes(warning));
  assert.ok(!inspectWorkspaceTheme("", panel.replace("}", "box-shadow: none; }")).includes(warning));
  for (const changed of [panel.replace("--o-line", "--o-danger"), panel.replace("10px", "99px"),
    panel.replace("var(--o-surface)", "white"), panel.replace("}", "box-shadow: 0 4px 20px black; }")]) {
    assert.ok(inspectWorkspaceTheme("", changed).includes(warning));
  }
});

test("a preference-dependent second theme fails", () => {
  const failures = inspectWorkspaceTheme(`
    :root { color-scheme: light dark; }
    @media (prefers-color-scheme: light) {
      :root { --o-ink: #202124; }
    }
  `);
  assert.ok(failures.length >= 2);
});

test("the former playful accent and floating panels fail", () => {
  const failures = inspectWorkspaceTheme(`
    :root {
      color-scheme: only light;
      --o-bg: #ffffff;
      --o-accent: #6d5bd0;
    }
  `);
  assert.ok(
    failures.includes(
      "Graphite requires #292a27 for --o-accent in the default palette.",
    ),
  );
  assert.ok(
    failures.includes(
      "Contextual tabs must use the flat professional editor treatment.",
    ),
  );
  assert.ok(
    failures.includes(
      "Team configuration must use compact, non-floating editor panels.",
    ),
  );
});

test("a purple floating startup shell fails", () => {
  const failures = inspectWorkspaceTheme(`
    ${graphiteRoot}
    .service-startup {
      color: #292534;
      background: #f7f4fb;
    }
    .service-startup__card {
      border: 1px solid #e3ddec;
      border-radius: 2rem;
      background: white;
    }
    .service-startup__mark {
      background: linear-gradient(145deg, #7663eb, #4f3ec7);
    }
  `);
  assert.ok(
    failures.includes(
      "The startup shell must use the editor surface and accent tokens.",
    ),
  );
});

test("boxed conversation and live-output streams fail", () => {
  const failures = inspectWorkspaceTheme(`
    ${graphiteRoot}
    ${darkRoot}
    .factory-rail {
      height: 100%;
      margin: 0;
      border-right: 1px solid #ddd;
      border-radius: 0;
      box-shadow: none;
      backdrop-filter: blur(22px);
    }
    .agent-activity-rail--primary .agent-work-narrative__stream-shell,
    .agent-activity-rail--primary .agent-token-stream {
      max-width: 980px;
      flex: 0 1 980px;
    }
    .agent-activity-rail--primary .agent-output-files {
      width: min(calc(100% - 40px), 912px);
      margin: 0 auto 18px;
    }
    /* P8-103 professional editor visual system. */
    .workspace-tabs { border-radius: 0; box-shadow: none; }
    .team-setup__roster { border: 1px solid var(--o-line); border-radius: 10px; background: var(--o-surface); }
    /* P8-104 professional dark theme. */
    .factory-settings__appearance {
      border-radius: 5px;
      background: var(--o-nav);
    }
    .factory-message--team > div {
      border: 1px solid red;
      border-radius: 12px;
      background: white;
      box-shadow: 0 8px 20px #0002;
    }
    .agent-work-narrative__note {
      border: 1px solid red;
      border-radius: 12px;
      background: white;
      box-shadow: 0 8px 20px #0002;
    }
  `);
  assert.ok(
    failures.includes("Project Chat must use flat rows instead of speaker cards."),
  );
  assert.ok(
    failures.includes("Live agent updates must use flat rows instead of bubbles."),
  );
});

test("a flattened human message fails", () => {
  const failures = inspectWorkspaceTheme(graphiteRoot);
  assert.ok(
    failures.includes(
      "Human Project Chat turns must retain their restrained light and dark message bubble.",
    ),
  );
});
