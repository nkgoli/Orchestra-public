/**
 * Checks the design templates (ADR-485): each is a valid HTML design of linked screens on a catalog theme, styled only by the design's
 * tokens and their inks so any theme restyles it, listed by kind of project and copied into a new design's document as named. ADR-486:
 * templates adapted from open-source projects name their source, whose licence travels in the catalog, and keep their look. ADR-488/489:
 * their placeholders and drawn pictures are picture slots that fill.
 */

import assert from "node:assert/strict";
import {
  PROJECT_DESIGN_PICTURE_RATIOS,
  PROJECT_DESIGN_TEMPLATES,
  PROJECT_DESIGN_TEMPLATE_NOTICES,
  PROJECT_DESIGN_THEME_FITS,
  ProjectDesignError,
  fillProjectDesignPictureSlots,
  parseProjectDesignDocument,
  projectDesignContrastWarnings,
  projectDesignLinkWarnings,
  projectDesignPictureSlots,
  projectDesignTemplate,
  projectDesignTemplateDocument,
  projectDesignTemplates,
  projectDesignTheme,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

/** A colour written as a value rather than named through a token: hex, a colour function or a named colour. */
const COLOUR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:white|black|red|green|blue|gr[ae]y|silver|orange|yellow|purple|pink|navy|teal|maroon|olive|lime|aqua|fuchsia)(?![\w-])/iu;

/** The parts of a screen's markup that paint: style attributes and SVG paint; words in the screen may name colours. */
function paint(html) {
  return [...html.matchAll(/\s(?:style|fill|stroke|stop-color|color)="([^"]*)"/gu)].map(([, value]) => value).join("\n");
}

/** The template ids in the order Design mode lists them: Orchestra's own beside those adapted from open-source templates. */
const IDS = ["dashboard", "analytics-admin", "support-inbox",
  "rail-journey", "museum-visit", "apartment-finder", "record-label", "trail-guide",
  "landing", "conference-program", "restaurant-menu", "saas-landing", "pricing-page", "developer-tool", "app-launch", "agency",
  "portfolio", "auth", "shop", "storefront", "blog", "clean-blog", "resume", "assessment", "mobile-app", "food-order", "community-feed", "team-chat",
  "workout-tracker", "game-menus"];

export async function verifyContract() {
  await assertContractCase("ADR-485/ADR-486/UI-175: the templates are HTML designs of linked screens, each on a catalog theme and for kinds of project", () => {
    assert.deepEqual(PROJECT_DESIGN_TEMPLATES.map(({ id }) => id), IDS);
    assert.equal(new Set(PROJECT_DESIGN_TEMPLATES.map(({ digest }) => digest)).size, PROJECT_DESIGN_TEMPLATES.length);
    for (const template of PROJECT_DESIGN_TEMPLATES) {
      assert.match(template.digest, /^[0-9a-f]{16}$/u, template.id);
      assert.notEqual(projectDesignTheme(template.theme), undefined, `${template.id} starts on a catalog theme`);
      assert.ok(template.fits.length > 0 && template.fits.every((fit) => PROJECT_DESIGN_THEME_FITS.includes(fit)), `${template.id} fits known kinds`);
      // Orchestra's own show a flow of screens; one adapted from an open-source template may be a single long page.
      assert.ok(template.screens.length >= (template.source === undefined ? 3 : 1), `${template.id} has its screens`);
      assert.equal(projectDesignTemplate(template.id), template);
      // The listing never carries markup; the document does.
      assert.equal("css" in template || template.screens.some((screen) => "html" in screen), false);
      const document = projectDesignTemplateDocument(template.id);
      assert.equal(document.format, "html");
      assert.deepEqual([document.title, document.summary, document.theme], [template.name, template.summary, template.theme]);
      assert.deepEqual(document.tokens, { ...projectDesignTheme(template.theme).tokens, ...template.look }, `${template.id} takes its theme's tokens and its look`);
      assert.deepEqual(document.screens.map(({ id, title }) => ({ id, title })), template.screens);
      assert.ok(document.screens.every((screen) => screen.device === (template.device === "desktop" ? undefined : template.device)), template.id);
      assert.deepEqual(projectDesignLinkWarnings(document), [], `${template.id}: every link reaches one of its screens`);
      if (template.screens.length > 1) assert.ok(document.screens.some(({ html }) => html.includes("screen:")), `${template.id} links its screens`);
      // Colours come only from tokens and inks, so a theme restyles the whole template.
      // Quoted strings (fonts, the licence notice) and attribute selectors, such as [data-color=black], do not paint.
      const css = document.css.replace(/"(?:[^"\\]|\\.)*"/gu, "\"\"").replace(/\[[^\]]*\]/gu, "[]");
      for (const [where, text] of [["css", css], ...document.screens.map(({ id, html }) => [id, paint(html)])]) {
        assert.doesNotMatch(text, COLOUR_LITERAL, `${template.id} ${where} names no colour of its own`);
      }
      // The document is already in the scanner's canonical form.
      assert.deepEqual(parseProjectDesignDocument(document), document, template.id);
    }
  });

  await assertContractCase("ADR-485: a template takes any catalog theme, title and summary; an unknown template or theme is refused", () => {
    for (const template of PROJECT_DESIGN_TEMPLATES) {
      const alternate = template.theme === "dracula" ? "nord" : "dracula";
      const document = projectDesignTemplateDocument(template.id, { theme: alternate, title: "Harbor", summary: "Moorings, booked." });
      assert.deepEqual([document.theme, document.title, document.summary], [alternate, "Harbor", "Moorings, booked."]);
      assert.deepEqual(document.tokens, projectDesignTheme(alternate).tokens);
      assert.equal(document.css, projectDesignTemplateDocument(template.id).css, "the stylesheet stays the template's own");
    }
    rejects(() => projectDesignTemplateDocument("no-such-template"), "DESIGN_TEMPLATE_UNKNOWN", "template: a template design_templates lists, such as dashboard");
    rejects(() => projectDesignTemplateDocument(undefined), "DESIGN_TEMPLATE_UNKNOWN");
    rejects(() => projectDesignTemplateDocument("dashboard", { theme: "no-such-theme" }), "DESIGN_THEME_UNKNOWN");
    rejects(() => projectDesignTemplateDocument("dashboard", { title: "" }), "DESIGN_TITLE_INVALID");
  });

  await assertContractCase("ADR-485: templates are listed by the kind of project they suit, in their order", () => {
    assert.deepEqual(projectDesignTemplates(), PROJECT_DESIGN_TEMPLATES);
    assert.deepEqual(projectDesignTemplates({ fits: "games" }).map(({ id }) => id), ["game-menus"]);
    for (const fit of PROJECT_DESIGN_THEME_FITS) {
      assert.deepEqual(projectDesignTemplates({ fits: fit }), PROJECT_DESIGN_TEMPLATES.filter(({ fits }) => fits.includes(fit)));
      assert.ok(projectDesignTemplates({ fits: fit }).length > 0, `some template suits ${fit}`);
    }
  });

  await assertContractCase("UI-175: every new starter has a linked journey and a way back to its cover", () => {
    for (const id of ["rail-journey", "museum-visit", "apartment-finder", "record-label", "trail-guide"]) {
      const { screens } = projectDesignTemplateDocument(id);
      const targets = screens.map(screen => [...screen.html.matchAll(/href="screen:([^"]+)"/gu)].map(match => match[1]));
      for (const [index, screen] of screens.entries()) {
        const next = screens[(index + 1) % screens.length];
        assert.ok(targets[index].includes(next.id), `${id}/${screen.id} links to ${next.id}`);
        if (index > 0) assert.ok(targets[index].includes(screens[0].id), `${id}/${screen.id} returns to the cover`);
      }
    }
  });

  await assertContractCase("UI-175: the shopper follows the same illustrated product into checkout and the portfolio links to the illustrated case study", () => {
    const shop = projectDesignTemplateDocument("storefront").screens;
    const portfolio = projectDesignTemplateDocument("portfolio").screens;
    assert.deepEqual(shop.map(({ id }) => id), ["catalog", "product", "bag", "checkout", "receipt"]);
    assert.deepEqual(portfolio.map(({ id }) => id), ["home", "case-study"]);
    for (const [index, screen] of shop.entries()) {
      assert.match(screen.html, /aria-label="[^"]*Kestrel dome tent/u, screen.id);
      if (index + 1 < shop.length) assert.ok(screen.html.includes(`href="screen:${shop[index + 1].id}"`), screen.id);
    }
    for (const screen of portfolio) assert.match(screen.html, /aria-label="Elevation drawing of turbine/u, screen.id);
    assert.match(portfolio[0].html, /href="screen:case-study"/u);
  });

  await assertContractCase("UI-175: practice offers keyboard choices and answer-specific feedback, and sample results reopen the missed item", () => {
    const [question, explanation, results] = projectDesignTemplateDocument("assessment").screens;
    assert.deepEqual([question.id, explanation.id, results.id], ["question", "explanation", "results"]);
    assert.equal((question.html.match(/type="radio"/gu) ?? []).length, 4);
    for (const choice of ["a", "b", "c", "d"]) {
      assert.ok(question.html.includes(`value="${choice}"`) && question.html.includes(`feedback-${choice}`));
    }
    assert.match(question.html, /<summary>Check selected answer<\/summary>/u);
    assert.match(results.html, /href="screen:explanation">Review the missed question/u);
    assert.match(explanation.html, /href="screen:question"/u);
  });

  await assertContractCase("ADR-486/UI-175: licensed illustrations keep local paint references and accessible text, and the restaurant and program work without scripts", () => {
    const [kitchen, menu] = projectDesignTemplateDocument("restaurant-menu").screens;
    const [program] = projectDesignTemplateDocument("conference-program").screens;
    assert.match(kitchen.html, /href="screen:menu"/u);
    assert.match(menu.html, /href="screen:home"/u);
    assert.match(kitchen.html, /aria-label="Hand-rolled tagliatelle/u);
    assert.match(program.html, /aria-label="Portrait of Amara/u);
    assert.match(program.html, /href="#schedule"/u);
    assert.match(program.html, /Day 1 · Thu 12 Nov/u);
    assert.match(program.html, /Day 2 · Fri 13 Nov/u);
    assert.doesNotMatch(program.html, /role="tabpanel"/u);
    for (const screen of [kitchen, program]) {
      const ids = [...screen.html.matchAll(/\sid="([^"]+)"/gu)].map(([, id]) => id);
      assert.equal(new Set(ids).size, ids.length, screen.title);
      const refs = [...screen.html.matchAll(/(?:url\(#|href="#)(illustration-[\w.-]+)/gu)].map(([, id]) => id);
      assert.ok(refs.length > 0 && refs.every((id) => ids.includes(id)), screen.title);
    }
  });

  await assertContractCase("ADR-486/NFR-SEC-001: a template adapted from an open-source template names its source, under a licence that lets Orchestra adapt and ship it, and the licence travels in the catalog and in every design started from it", () => {
    const imported = PROJECT_DESIGN_TEMPLATES.filter(({ source }) => source !== undefined);
    assert.deepEqual(imported.map(({ id }) => id), ["analytics-admin", "support-inbox", "conference-program", "restaurant-menu", "saas-landing", "pricing-page", "developer-tool", "app-launch", "agency",
      "portfolio", "storefront", "clean-blog", "resume"]);
    assert.deepEqual(Object.keys(PROJECT_DESIGN_TEMPLATE_NOTICES).sort(), [...new Set(imported.map(({ source }) => source.key))].sort());
    for (const { id, source } of imported) {
      assert.match(source.url, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/u, id);
      assert.equal(source.licence, "MIT", id);
      assert.match(PROJECT_DESIGN_TEMPLATE_NOTICES[source.key], /Permission is hereby granted, free of charge/u, `${id}: the licence's own words travel`);
      assert.match(PROJECT_DESIGN_TEMPLATE_NOTICES[source.key], /Copyright \(c\)/iu, `${id}: with its copyright`);
      // The scanner leaves comments out, so the notice is a custom property the design's stylesheet keeps, on any theme.
      const notice = /^:root\s*\{\s*--template-notice:\s*"(?:[^"\\]|\\.)*";?\s*\}/u.exec(projectDesignTemplateDocument(id, { theme: "nord" }).css)?.[0] ?? "";
      assert.ok(notice.includes(`Adapted from ${source.name} (${source.url.slice("https://".length)}, commit `), `${id}: the notice names its source`);
      const words = (text) => text.replaceAll("\\\"", "\"").replace(/\s+/gu, " ").trim();
      assert.ok(words(notice).includes(words(PROJECT_DESIGN_TEMPLATE_NOTICES[source.key])), `${id}: the design keeps the licence's own words`);
    }
    for (const { id } of PROJECT_DESIGN_TEMPLATES.filter(({ source }) => source === undefined)) {
      assert.ok(!projectDesignTemplateDocument(id).css.includes("--template-notice"), `${id}: Orchestra's own template carries no notice`);
    }
    // A look holds fonts and corners only, which apply on the template's own theme.
    const resume = projectDesignTemplate("resume");
    assert.deepEqual(resume.look, { headingFont: "bebas-neue" });
    assert.equal(projectDesignTemplateDocument("resume").tokens.headingFont, "bebas-neue");
    assert.equal(projectDesignTemplateDocument("resume", { theme: "nord" }).tokens.headingFont, projectDesignTheme("nord").tokens.headingFont);
    assert.deepEqual(projectDesignTemplateDocument("resume", { theme: resume.theme }), projectDesignTemplateDocument("resume"), "naming its own theme is the same");
  });

  await assertContractCase("UI-175: every template reads as a real product, with no placeholder words such as lorem ipsum", () => {
    for (const template of PROJECT_DESIGN_TEMPLATES) {
      for (const screen of projectDesignTemplateDocument(template.id).screens) {
        assert.doesNotMatch(screen.html, /lorem|ipsum|dolor sit/iu, `${template.id}/${screen.id}`);
      }
    }
  });

  await assertContractCase("ADR-490/NFR-UX-001: every template's words read on its own theme, so a design started from one begins without contrast warnings", () => {
    for (const template of PROJECT_DESIGN_TEMPLATES) {
      assert.deepEqual(projectDesignContrastWarnings(projectDesignTemplateDocument(template.id)), [], template.id);
    }
  });

  await assertContractCase("ADR-488/ADR-489/UI-175: every template's picture placeholders and drawn pictures are slots with unique ids, labels and shapes generate_image draws, and each fills; logos and badges stay decorative", () => {
    const counts = {};
    for (const template of PROJECT_DESIGN_TEMPLATES) {
      const document = projectDesignTemplateDocument(template.id);
      let total = 0;
      for (const screen of document.screens) {
        const slots = projectDesignPictureSlots(screen.html);
        assert.equal(new Set(slots.map(({ slot }) => slot)).size, slots.length, `${template.id}/${screen.id}: each slot's id is unique in its screen`);
        for (const slot of slots) {
          assert.ok(slot.label !== undefined && slot.label.length >= 3 && slot.label.length <= 200, `${template.id}/${screen.id}/${slot.slot}: says what it shows`);
          assert.ok(PROJECT_DESIGN_PICTURE_RATIOS.includes(slot.ratio), `${template.id}/${screen.id}/${slot.slot}: a shape generate_image draws`);
          assert.equal(slot.picture, undefined, `${template.id}/${screen.id}/${slot.slot}: starts open`);
        }
        // Each slot takes a picture, and the filled screen is still a design the scanner keeps.
        if (slots.length > 0) {
          const filled = fillProjectDesignPictureSlots(screen.html, slots.map(({ slot }) => ({ slot, picture: "deliverable:task-1/pictures/photo.png" })), screen.id);
          const scanned = parseProjectDesignDocument({ format: "html", title: template.name, tokens: {}, screens: [{ id: screen.id, title: screen.title, html: filled }] });
          assert.ok(projectDesignPictureSlots(scanned.screens[0].html).every(({ picture }) => picture === "deliverable:task-1/pictures/photo.png"),
            `${template.id}/${screen.id}: every slot fills`);
        }
        // An adapted template's other picture placeholders are strips, such as logos and store badges.
        for (const strip of screen.html.match(/<span class="tpl-art[^>]*>/gu) ?? []) {
          if (!strip.includes("data-picture=")) assert.match(strip, /aria-label="Logo"/u, `${template.id}/${screen.id}: a placeholder that is no slot is a logo`);
        }
        total += slots.length;
      }
      counts[template.id] = total;
    }
    // ADR-489: drawn artwork that stands for a picture is a slot too; interface mocks, charts and maps in an app stay drawn.
    assert.deepEqual(counts, { dashboard: 0, "analytics-admin": 5, "support-inbox": 3,
      "rail-journey": 1, "museum-visit": 2, "apartment-finder": 2, "record-label": 4, "trail-guide": 2,
      landing: 0, "conference-program": 9, "restaurant-menu": 7,
      "saas-landing": 1, "pricing-page": 0, "developer-tool": 0, "app-launch": 3, agency: 13, portfolio: 0, auth: 0, shop: 3, storefront: 5, blog: 2,
      "clean-blog": 0, resume: 1, assessment: 0, "mobile-app": 0, "food-order": 9, "community-feed": 8, "team-chat": 3,
      "workout-tracker": 2, "game-menus": 0 });
  });

}
