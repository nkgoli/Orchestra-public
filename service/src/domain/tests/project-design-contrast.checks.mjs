/**
 * Checks contrast warnings (ADR-490): words a design colours so they will not read are reported, with where they are, the two colours
 * and the ratio. Block designs warn for Headings and Texts in a colour drawn as it is on the fill they sit on, never for text and muted,
 * which take an ink; HTML designs warn for the base words on the palette, for each rule that colours words the screens show and for an
 * element's own style, measured on the fill the same declarations give, on a fill around them or on both the background and a surface.
 * What cannot be measured, such as a picture or a gradient behind the words, is left out; a wireframe has none.
 */

import assert from "node:assert/strict";
import {
  PROJECT_DESIGN_CONTRAST,
  parseProjectDesignDocument,
  projectDesignContrastRatio,
  projectDesignContrastWarnings,
  projectDesignWarnings,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// The default look: amber accent #f59e0b on white is about 2.1:1, blue primary #2563eb about 5.1:1, slate muted #64748b about 4.7:1.
const AMBER = "#f59e0b", WHITE = "#ffffff", SURFACE = "#f8fafc", NAVY = "#0f172a";

/** A ratio as the warnings show it: rounded down to one decimal. */
const shown = (first, second) => `${Math.floor(projectDesignContrastRatio(first, second) * 10) / 10}:1`;

/** A block design with one screen holding the blocks given. */
function blocks(content, extra = {}) {
  return parseProjectDesignDocument({ title: "Contrast", ...extra, screens: [{ id: "home", title: "Home", content }] });
}

/** An HTML design with one screen's markup on the stylesheet given. */
function html(markup, css, extra = {}) {
  return parseProjectDesignDocument({ format: "html", title: "Contrast", css, ...extra, screens: [{ id: "home", title: "Home", html: markup }] });
}

export async function verifyContract() {
  await assertContractCase("ADR-490/NFR-UX-001: a block's words in a colour drawn as it is warn on the fill they sit on; text and muted never do", () => {
    const design = blocks([
      { type: "Text", props: { id: "eyebrow", text: "New season", color: "accent", variant: "eyebrow" } },
      { type: "Text", props: { id: "quiet", text: "Shipping included", color: "muted" } },
      { type: "Heading", props: { id: "title", text: "Coats", color: "primary" } },
      { type: "Card", props: { id: "card", content: [{ type: "Text", props: { id: "price", text: "£120", color: "accent" } }] } },
      { type: "Stack", props: { id: "dark", background: "text", content: [
        { type: "Text", props: { id: "on-dark", text: "Reads", color: "accent" } },
        { type: "Text", props: { id: "blue-on-dark", text: "Does not", color: "primary" } },
      ] } },
      { type: "Stack", props: { id: "blend", gradient: "accent", content: [{ type: "Text", props: { id: "unknown", text: "On a gradient", color: "accent" } }] } },
      { type: "Heading", props: { id: "big", text: "Big", level: 1, color: "accent" } },
    ]);
    assert.deepEqual(projectDesignContrastWarnings(design), [
      `screens[0].content[0].props.color (Text eyebrow): accent ${AMBER} on background ${WHITE} is ${shown(AMBER, WHITE)}; words need 4.5:1. `
        + "Words in text or muted take an ink that reads on every fill.",
      `screens[0].content[3].props.content[0].props.color (Text price): accent ${AMBER} on surface ${SURFACE} is ${shown(AMBER, SURFACE)}; words need 4.5:1. `
        + "Words in text or muted take an ink that reads on every fill.",
      `screens[0].content[4].props.content[1].props.color (Text blue-on-dark): primary #2563eb on text ${NAVY} is ${shown("#2563eb", NAVY)}; `
        + "words need 4.5:1. Words in text or muted take an ink that reads on every fill.",
      `screens[0].content[6].props.color (Heading big): accent ${AMBER} on background ${WHITE} is ${shown(AMBER, WHITE)}; large words need 3:1. `
        + "Words in text or muted take an ink that reads on every fill.",
    ]);
    // A level-one heading draws large, so it needs 3:1 where body words need 4.5:1.
    assert.deepEqual(PROJECT_DESIGN_CONTRAST, { words: 4.5, large: 3 });
    // A wireframe draws in greys, so its colours say nothing about contrast.
    assert.deepEqual(projectDesignContrastWarnings({ ...design, wireframe: true }), []);
    // A component's blocks sit on the background where they are written.
    const shared = parseProjectDesignDocument({ title: "Shared", components: [{ id: "promo", title: "Promo",
      content: [{ type: "Text", props: { id: "promo-line", text: "Sale", color: "accent" } }] }],
    screens: [{ id: "home", title: "Home", content: [{ type: "Component", props: { id: "promo-here", use: "promo" } }] }] });
    assert.match(projectDesignContrastWarnings(shared)[0], /^components\[0\]\.content\[0\]\.props\.color \(Text promo-line\): accent/u);
  });

  await assertContractCase("ADR-490/NFR-UX-001: an HTML design warns for the rules and styles that colour shown words, on the fill it can tell", () => {
    const css = [
      ".eyebrow { color: var(--design-accent); }",
      ".ghost { color: var(--design-accent); }",
      ".link:hover { color: var(--design-accent); }",
      ".error { display: none; color: var(--design-accent); }",
      ".badge { background: var(--design-accent); color: #ffffff; }",
      ".cta { background: var(--design-primary); color: var(--design-on-primary); }",
      ".hero { background: var(--design-text); } .hero .kicker { color: var(--design-muted); }",
      ".nav { background: var(--design-text); } @media (min-width: 800px) { .nav { background: transparent; } } .nav .brand { color: var(--design-muted); }",
      ".lead svg[data-icon] { color: var(--design-accent); }",
      "h1 { color: var(--design-accent); }",
    ].join("\n");
    const markup = "<header class=\"nav\"><span class=\"brand\">Field</span></header><section class=\"hero\"><p class=\"kicker\">Autumn</p>"
      + "<h1>Coats</h1></section><p class=\"eyebrow\">New</p><a class=\"link\" href=\"#top\">Top</a><p class=\"error\">Required</p>"
      + "<span class=\"badge\">Sale</span><button class=\"cta\">Buy</button><p class=\"lead\"><svg data-icon=\"star\"></svg>Rated</p>"
      + "<span style=\"color: #999999\">Small print</span>";
    const warnings = projectDesignContrastWarnings(html(markup, css));
    assert.deepEqual(warnings, [
      `css: .eyebrow: color var(--design-accent) ${AMBER} is ${shown(AMBER, WHITE)} on the background and ${shown(AMBER, SURFACE)} on a surface; words need 4.5:1.`,
      `css: .badge: color #ffffff #ffffff on its background var(--design-accent) ${AMBER} is ${shown(WHITE, AMBER)}; words need 4.5:1.`,
      `css: .hero .kicker: color var(--design-muted) #64748b on the fill around it ${NAVY} is ${shown("#64748b", NAVY)}; words need 4.5:1.`,
      `css: h1: color var(--design-accent) ${AMBER} is ${shown(AMBER, WHITE)} on the background and ${shown(AMBER, SURFACE)} on a surface; large words need 3:1.`,
      `screens[0].html: <span style>: color #999999 #999999 is ${shown("#999999", WHITE)} on the background and ${shown("#999999", SURFACE)} on a surface; `
        + "words need 4.5:1.",
    ]);
    // Left out: a rule no screen uses, a state, hidden words, an ink on its fill, a fill @media clears, and icons.
    for (const quiet of [".ghost", ".link:hover", ".error", ".cta", ".nav .brand", "svg[data-icon]"]) {
      assert.ok(warnings.every((warning) => !warning.startsWith(`css: ${quiet}`)), quiet);
    }
  });

  await assertContractCase("ADR-490: an HTML design's base words warn when the text colour does not read on the background or a surface", () => {
    const pale = html("<p>Hello</p>", "", { tokens: { colors: { text: "#9ca3af" } } });
    assert.deepEqual(projectDesignContrastWarnings(pale), [
      `tokens.colors.text: text #9ca3af on background ${WHITE} is ${shown("#9ca3af", WHITE)}; words need 4.5:1.`,
      `tokens.colors.text: text #9ca3af on surface ${SURFACE} is ${shown("#9ca3af", SURFACE)}; words need 4.5:1.`,
    ]);
    // The default look reads.
    assert.deepEqual(projectDesignContrastWarnings(html("<p>Hello</p>", "")), []);
  });

  await assertContractCase("ADR-490: a reply names twelve contrast warnings and counts the rest, after the links to screens not designed yet", () => {
    const many = blocks(Array.from({ length: 15 }, (_, index) => ({ type: "Text", props: { id: `t${index}`, text: "Sale", color: "accent" } })));
    const warnings = projectDesignContrastWarnings(many);
    assert.equal(warnings.length, 13);
    assert.equal(warnings.at(-1), "…and 3 more words that may not read");
    const linked = blocks([{ type: "Button", props: { id: "next", label: "Next", goesTo: "later" } },
      { type: "Text", props: { id: "amber", text: "Sale", color: "accent" } }]);
    const both = projectDesignWarnings(linked);
    assert.equal(both.length, 2);
    assert.match(both[0], /no screen later yet/u);
    assert.match(both[1], /\(Text amber\): accent/u);
  });
}
