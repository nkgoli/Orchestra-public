/**
 * Checks HTML designs (ADR-404): the strict scanner's canonical form, the hostile corpus it refuses, the rules of the html format, writes of a
 * screen and of the stylesheet, and the pages and stylesheet the design view listener serves.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PROJECT_DESIGN_FONT_FAMILIES,
  PROJECT_DESIGN_HTML_LIMITS,
  PROJECT_DESIGN_ICON_COUNT,
  PROJECT_DESIGN_ICON_NAMES,
  PROJECT_DESIGN_ICON_SET,
  isProjectDesignIcon,
  ProjectDesignError,
  ProjectDesignHtmlError,
  isProjectDesignPicture,
  parseProjectDesignDocument,
  projectDesignHtmlScreen,
  projectDesignHtmlServed,
  projectDesignImages,
  projectDesignLinkWarnings,
  projectDesignScreenImages,
  scanProjectDesignCss,
  scanProjectDesignHtml,
  writeProjectDesignScreen,
  projectDesignInks,
} from "../../../dist/domain/index.js";
import { lucideIconShapes } from "../../../dist/infrastructure/index.js";
import { FakeProjectDesignFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

/** An HTML design of one screen with this markup, and a stylesheet when given. */
function htmlScreen(html, css) {
  return { format: "html", title: "One", ...(css === undefined ? {} : { css }), screens: [{ id: "home", title: "Home", html }] };
}

/** The canonical markup of one screen. */
function canonical(html) {
  return parseProjectDesignDocument(htmlScreen(html)).screens[0].html;
}

/** Verifies HTML designs. */
export async function verifyContract() {
  const designs = new FakeProjectDesignFactory();

  await assertContractCase("ADR-404/UI-175: an HTML design keeps its stylesheet and each screen's markup in the scanner's canonical form", () => {
    const bakery = parseProjectDesignDocument(designs.htmlBakery());
    assert.equal(bakery.format, "html");
    assert.deepEqual(Object.keys(bakery), ["title", "summary", "format", "tokens", "css", "screens"]);
    assert.deepEqual(bakery.tokens.colors.primary, "#9a3412");
    assert.deepEqual(bakery.screens.map(({ id, device, content }) => [id, device, content]), [["home", "phone", []], ["cart", "phone", []]]);
    // Reading the canonical form again changes nothing.
    assert.deepEqual(parseProjectDesignDocument(structuredClone(bakery)), bakery);
    // Values are double-quoted and escaped, closing slashes become end tags, void end tags and namespace declarations are left out.
    assert.equal(canonical("<a href=screen:cart class='pill big'>Go</a>"), "<a href=\"screen:cart\" class=\"pill big\">Go</a>");
    assert.equal(canonical("<div/><br/><img src=\"input:" + "a".repeat(64) + "\" alt=\"Tom &amp; Jerry\"></img>"),
      `<div></div><br><img src="input:${"a".repeat(64)}" alt="Tom &amp; Jerry">`);
    assert.equal(canonical("<svg xmlns=\"http://www.w3.org/2000/svg\" VIEWBOX=\"0 0 4 4\"><RECT width=\"4\" height=\"4\"/></svg>"),
      "<svg viewBox=\"0 0 4 4\"><rect width=\"4\" height=\"4\"></rect></svg>");
    assert.equal(canonical("<input type=checkbox checked disabled>"), "<input type=\"checkbox\" checked disabled>");
    // A decoded value is written back escaped, so the browser reads exactly what was checked.
    assert.equal(canonical("<p title=\"a &quot;b&quot; &lt;c&gt; &#39;d&#39; &mdash;\">x</p>"), "<p title=\"a &quot;b&quot; &lt;c&gt; 'd' —\">x</p>");
    assert.equal(canonical("<p title=\"&colon;\">x</p>"), "<p title=\"&amp;colon;\">x</p>");
    // Styles lose their comments and keep their strings, re-quoted.
    const css = scanProjectDesignCss(".a { /* note */ content: 'it\\'s'; background: url( #g ) }", { at: "css", picture: isProjectDesignPicture });
    assert.equal(css.css, ".a {   content: \"it's\"; background: url(\"#g\") }");
    assert.equal(parseProjectDesignDocument(htmlScreen("<p style=\"color: red; /* x */ font: 12px 'Inter Variable'\">x</p>")).screens[0].html,
      "<p style=\"color: red;   font: 12px &quot;Inter Variable&quot;\">x</p>");
    // An empty stylesheet and empty markup are allowed and kept out or empty.
    const empty = parseProjectDesignDocument({ format: "html", title: "Empty", css: "  ", screens: [{ id: "home", title: "Home" }] });
    assert.deepEqual([Object.hasOwn(empty, "css"), empty.screens[0].html], [false, ""]);
    // A block design is unchanged and says no format.
    assert.equal(Object.hasOwn(parseProjectDesignDocument({ ...designs.signIn(), format: "blocks" }), "format"), false);
  });

  await assertContractCase("ADR-404/NFR-SEC-001: the scanner refuses every case of the hostile corpus, naming the place and what it allows, never the value written", () => {
    const cases = designs.hostileHtmlCases();
    assert.ok(cases.length >= 50);
    for (const hostile of cases) {
      assert.throws(() => parseProjectDesignDocument(htmlScreen(hostile.html ?? "<p>x</p>", hostile.css)), (error) => {
        assert.ok(error instanceof ProjectDesignError, hostile.label);
        assert.ok(["DESIGN_HTML_INVALID", "DESIGN_CSS_INVALID"].includes(error.code), `${hostile.label}: ${error.code}`);
        assert.match(error.detail, hostile.css === undefined ? /^screens\[0\]\.html, line \d+: / : /^css, line \d+: /u, hostile.label);
        assert.doesNotMatch(error.detail, /example\.com|alert\(|base64/u, hostile.label);
        return true;
      }, hostile.label);
    }
    rejects(() => parseProjectDesignDocument(htmlScreen("<p>Hi</p>\n<main>\n<script>alert(1)</script>")), "DESIGN_HTML_INVALID",
      "screens[0].html, line 3: <script>: scripts do not run in designs");
    rejects(() => parseProjectDesignDocument(htmlScreen("<a href=\"https://example.com/\">x</a>")), "DESIGN_HTML_INVALID",
      "screens[0].html, line 1: <a href>: a link goes to another screen of the design as screen:<id>, or within the screen as #<id>; never a web address");
    rejects(() => parseProjectDesignDocument(htmlScreen("<p>x</p>", ".a { color: red }\n\n@import \"x.css\";")), "DESIGN_CSS_INVALID",
      "css, line 3: @import: not allowed; a design's stylesheet may use @media, @supports, @keyframes, @container and @layer, and names only the bundled fonts");
    rejects(() => parseProjectDesignDocument(htmlScreen("<p class=\"x>Hi</p>")), "DESIGN_HTML_INVALID", "screens[0].html, line 1: <p>: an attribute's quote is closed");
    rejects(() => parseProjectDesignDocument(htmlScreen("<div class=a class=b>x</div>")), "DESIGN_HTML_INVALID", "screens[0].html, line 1: <div class>: each attribute once");
    rejects(() => parseProjectDesignDocument(htmlScreen("<p>a < b</p>")), "DESIGN_HTML_INVALID");
    rejects(() => parseProjectDesignDocument(htmlScreen("<p>\u0007</p>")), "DESIGN_HTML_INVALID");
    // Text in a textarea is the browser's text, never markup, so markup inside it is checked as markup anyway.
    rejects(() => parseProjectDesignDocument(htmlScreen("<textarea><script>alert(1)</script></textarea>")), "DESIGN_HTML_INVALID");
  });

  await assertContractCase("ADR-404/UI-175/FR-TOOL-001: the html format holds markup and a stylesheet only, within its limits", () => {
    rejects(() => parseProjectDesignDocument({ ...designs.signIn(), css: ".a{}" }), "DESIGN_FIELD_UNKNOWN", "design.css: only an HTML design has a stylesheet; set format html");
    rejects(() => parseProjectDesignDocument({ ...designs.signIn(), screens: [{ ...designs.signIn().screens[0], html: "<p>x</p>" }] }), "DESIGN_FIELD_UNKNOWN",
      "screens[0].html: only an HTML design's screens hold markup; set format html");
    rejects(() => parseProjectDesignDocument({ ...htmlScreen("<p>x</p>"), format: "markdown" }), "DESIGN_FORMAT_INVALID", "format: blocks or html");
    rejects(() => parseProjectDesignDocument({ ...htmlScreen("<p>x</p>"), wireframe: true }), "DESIGN_FIELD_UNKNOWN");
    rejects(() => parseProjectDesignDocument({ ...htmlScreen("<p>x</p>"), components: [] }), "DESIGN_FIELD_UNKNOWN");
    rejects(() => parseProjectDesignDocument({ format: "html", title: "x", screens: [{ id: "home", title: "Home", top: [], html: "" }] }), "DESIGN_FIELD_UNKNOWN",
      "screens[0].top: an HTML design's screen has no bars; write them in its html");
    rejects(() => parseProjectDesignDocument({ format: "html", title: "x", screens: [{ id: "home", title: "Home", content: [{ type: "Divider", props: { id: "d" } }] }] }),
      "DESIGN_HTML_INVALID", "screens[0].content: an HTML design's screen holds its markup in html; leave content out");
    rejects(() => parseProjectDesignDocument({ format: "html", title: "x", screens: [{ id: "home", title: "Home", html: 7 }] }), "DESIGN_HTML_INVALID",
      "screens[0].html: the screen's markup as text");
    rejects(() => parseProjectDesignDocument({ ...htmlScreen("<p>x</p>"), css: 7 }), "DESIGN_CSS_INVALID", "css: the design's stylesheet as text");
    rejects(() => parseProjectDesignDocument(htmlScreen(`<p>${"x".repeat(PROJECT_DESIGN_HTML_LIMITS.html)}</p>`)), "DESIGN_HTML_INVALID",
      "screens[0].html: at most 96 KiB of markup a screen");
    rejects(() => parseProjectDesignDocument(htmlScreen("<p>x</p>", `.a{content:"${"x".repeat(PROJECT_DESIGN_HTML_LIMITS.css)}"}`)), "DESIGN_CSS_INVALID");
    rejects(() => parseProjectDesignDocument(htmlScreen(`<p title="${"x".repeat(PROJECT_DESIGN_HTML_LIMITS.value + 1)}">x</p>`)), "DESIGN_HTML_INVALID");
    // Forty screens of 15 KiB fit their own limits but not the design's 512 KiB.
    const screen = `<p>${"x".repeat(15 * 1024)}</p>`;
    rejects(() => parseProjectDesignDocument({ format: "html", title: "Big", screens: Array.from({ length: 40 }, (_, index) => ({ id: `s${index}`, title: `S${index}`, html: screen })) }),
      "DESIGN_TOO_LARGE", "design: at most 512 KiB; move some screens into another design");
    const fits = parseProjectDesignDocument({ format: "html", title: "Big", screens: Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, title: `S${index}`, html: screen })) });
    assert.equal(fits.screens.length, 30);
  });

  await assertContractCase("ADR-404/UI-175: an HTML design lists its pictures and its links ahead to screens not designed yet", () => {
    const bakery = parseProjectDesignDocument(designs.htmlBakery());
    assert.deepEqual(projectDesignImages(bakery), [designs.heroImage, designs.photoImage]);
    assert.deepEqual(projectDesignScreenImages(bakery, bakery.screens[0]), [designs.heroImage, designs.photoImage]);
    assert.deepEqual(projectDesignScreenImages(bakery, bakery.screens[1]), [designs.heroImage]);
    assert.deepEqual(projectDesignLinkWarnings(bakery), []);
    const ahead = parseProjectDesignDocument(designs.htmlBakery({ screens: [designs.htmlBakery().screens[0]] }));
    assert.deepEqual(projectDesignLinkWarnings(ahead), ["screens[0].html: a link to screen:cart, which this design does not have yet"]);
    assert.deepEqual(projectDesignHtmlScreen(bakery.screens[0]), { html: bakery.screens[0].html, pictures: [designs.photoImage], links: ["cart"],
      headings: ["Bread worth waking for", "Today's bake"] });
    // A picture in a style attribute counts, and a screen's links are each named once.
    const styled = scanProjectDesignHtml(`<a href="screen:a">1</a><a href="screen:a">2</a><p style="background: url('${designs.logoImage}')">x</p>`,
      { at: "html", picture: isProjectDesignPicture });
    assert.deepEqual([styled.links, styled.pictures], [["a"], [designs.logoImage]]);
  });

  await assertContractCase("ADR-404/UI-175: a screen and the stylesheet are each written into the latest revision unless that same part changed after the writer's read", () => {
    const base = parseProjectDesignDocument(designs.htmlBakery());
    const cart = { ...base.screens[1], html: "<main><h2>Basket</h2></main>" };
    const otherWriter = writeProjectDesignScreen(base, base, undefined, ".pill { color: red; }");
    assert.equal(otherWriter.css, ".pill { color: red; }");
    // A screen written on the older read keeps the newer stylesheet.
    const merged = writeProjectDesignScreen(otherWriter, base, cart);
    assert.deepEqual([merged.css, merged.screens[1].html], [".pill { color: red; }", "<main><h2>Basket</h2></main>"]);
    rejects(() => writeProjectDesignScreen(otherWriter, base, undefined, ".pill { color: blue; }"), "DESIGN_CSS_CONFLICT");
    // A screen and the stylesheet go together.
    const both = writeProjectDesignScreen(base, base, { id: "about", title: "About", html: "<p class=\"note\">Since 1987</p>" }, ".note { font-style: italic; }");
    assert.deepEqual([both.screens.map(({ id }) => id), both.css], [["home", "cart", "about"], ".note { font-style: italic; }"]);
    rejects(() => writeProjectDesignScreen(base, base, undefined, undefined), "DESIGN_SCREEN_INVALID", "screen: a screen to write, the stylesheet (css), or both");
    const blocks = parseProjectDesignDocument(designs.signIn());
    rejects(() => writeProjectDesignScreen(blocks, blocks, undefined, ".a{}"), "DESIGN_FIELD_UNKNOWN", "css: only an HTML design has a stylesheet");
    // A refusal inside the written screen names it screen, with the line.
    rejects(() => writeProjectDesignScreen(base, base, { id: "cart", title: "Cart", html: "<p>ok</p>\n<iframe></iframe>" }), "DESIGN_HTML_INVALID",
      "screen.html, line 2: <iframe>: designs hold no frames");
    rejects(() => writeProjectDesignScreen(base, base, undefined, ".a { background: url(https://example.com/x.png) }"), "DESIGN_CSS_INVALID");
  });

  await assertContractCase("ADR-404/NFR-SEC-001: a grant serves each screen as a script-free page with links to its screens and pictures it holds, on the tokens' stylesheet", () => {
    const bakery = parseProjectDesignDocument(designs.htmlBakery());
    const served = projectDesignHtmlServed(bakery, new Set([designs.photoImage]));
    const home = served.pages.get("home");
    assert.match(home, /^<!doctype html>\n<html data-design-format="html" data-design-ready="true" data-design-screen="home">/u);
    assert.match(home, /<link rel="stylesheet" href="assets\/design-fonts\.css">\n<link rel="stylesheet" href="design\.css">/u);
    assert.match(home, /<a class="pill" href="\?screen=cart">Order now<\/a>/u);
    assert.match(home, new RegExp(`<img class="loaf" src="image\\?ref=${encodeURIComponent(designs.photoImage)}" alt="A sliced country loaf">`, "u"));
    assert.doesNotMatch(home, /<script|screen:|input:/u);
    // The stylesheet's picture the grant does not hold becomes none; the tokens are custom properties under the design's own styles.
    assert.match(served.stylesheet, /^:root \{\n {2}--design-primary: #9a3412;/u);
    assert.match(served.stylesheet, /--design-heading-font: "Playfair Display Variable", ui-serif, Georgia, serif;/u);
    assert.match(served.stylesheet, /center \/ cover; \}/u);
    assert.match(served.stylesheet, /url\("image|none center/u);
    assert.doesNotMatch(served.stylesheet, /input:/u);
    assert.ok(served.stylesheet.indexOf("--design-primary") < served.stylesheet.indexOf(".hero {"));
    // ADR-485: the ink that reads on each colour is a custom property too.
    const inks = projectDesignInks(bakery.tokens.colors);
    assert.ok(served.stylesheet.includes(`  --design-on-primary: ${inks.primary};\n`));
    assert.equal(inks.background, bakery.tokens.colors.text);
    // A link to a screen the design does not have yet is left without an address; the page title is escaped.
    const ahead = projectDesignHtmlServed({ tokens: bakery.tokens, screens: [{ id: "a", title: "Tom & <Jerry>", html: "<a href=\"screen:b\">Next</a>" }] }, new Set());
    assert.match(ahead.pages.get("a"), /<title>Tom &amp; &lt;Jerry&gt;<\/title>/u);
    assert.match(ahead.pages.get("a"), /<body><a>Next<\/a><\/body>/u);
    // Stored markup that no longer reads is served as a page that only says so.
    const stale = projectDesignHtmlServed({ tokens: bakery.tokens, css: "@import \"x.css\";", screens: [{ id: "a", title: "A", html: "<script>alert(1)</script>" }] }, new Set());
    assert.match(stale.pages.get("a"), /data-design-error="DESIGN_RENDER_MARKUP_INVALID"/u);
    assert.doesNotMatch(stale.pages.get("a") + stale.stylesheet, /alert|import/u);
  });

  await assertContractCase("ADR-404/UI-175: the font families an HTML design's tokens name are the ones Design mode draws with", () => {
    const canvas = readFileSync(new URL("../../../../app/src/ui/design-canvas.css", import.meta.url), "utf8");
    for (const [font, families] of Object.entries(PROJECT_DESIGN_FONT_FAMILIES)) {
      assert.match(canvas, new RegExp(`--design-family-${font}: ${families.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")};`, "u"), font);
    }
    // ADR-479: each of the ten families bundled beside them is loaded with the app, so a design draws it on any machine and offline.
    const loaded = readFileSync(new URL("../../../../app/src/ui/design-fonts.css", import.meta.url), "utf8");
    for (const font of ["instrument-serif", "instrument-sans", "newsreader", "bitter", "bricolage-grotesque", "manrope", "dm-sans", "sora", "ibm-plex-sans",
      "jetbrains-mono"]) {
      assert.match(loaded, new RegExp(`^@import "@fontsource(?:-variable)?/${font}/index\\.css";$`, "mu"), font);
      assert.ok(Object.hasOwn(PROJECT_DESIGN_FONT_FAMILIES, font), font);
    }
  });

  await assertContractCase("ADR-479/UI-175/NFR-SEC-001: an HTML design places a Lucide icon by name, stored as a reference and drawn when served", () => {
    const scan = (html, rewrite) => scanProjectDesignHtml(html, { at: "html", picture: isProjectDesignPicture, ...(rewrite === undefined ? {} : { rewrite }) }).html;
    // The canonical form keeps the name and Lucide's stroke style, never a drawing: what the author wrote inside is read and left out.
    const stored = scan("<p>Go <svg data-icon=\"arrow-right\"><path d=\"M0 0\"/></svg></p>");
    assert.equal(stored, "<p>Go <svg data-icon=\"arrow-right\" width=\"24\" height=\"24\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" "
      + "stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"></svg></p>");
    assert.equal(scan(stored), stored, "scanning the canonical form again changes nothing");
    // The author's size, label and class stay; a label replaces aria-hidden, and the viewBox stays on the icon's grid.
    assert.equal(scan("<svg data-icon=\"star\" class=\"rating\" width=\"16\" viewBox=\"0 0 99 99\" aria-label=\"Rated\"></svg>"),
      "<svg data-icon=\"star\" class=\"rating\" width=\"16\" viewBox=\"0 0 24 24\" aria-label=\"Rated\" height=\"24\" fill=\"none\" stroke=\"currentColor\" "
      + "stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"></svg>");
    // A served screen draws Lucide's own strokes inside the icon, and a self-closed icon draws too.
    const bakery = parseProjectDesignDocument(designs.htmlBakery());
    const served = projectDesignHtmlServed({ tokens: bakery.tokens, screens: [{ id: "a", title: "A", html: stored + "<svg data-icon=\"check\"/>" }] }, new Set(),
      lucideIconShapes);
    assert.match(served.pages.get("a"), /aria-hidden="true"><path d="M5 12h14"><\/path><path d="m12 5 7 7-7 7"><\/path><\/svg>/u);
    assert.match(served.pages.get("a"), /<svg data-icon="check"[^>]*><path d="M20 6 9 17l-5-5"><\/path><\/svg>/u);
    // The domain's names are exactly the pinned package's, whose drawings the design view server bundles.
    const nodes = JSON.parse(readFileSync(new URL("../../../../node_modules/lucide-static/icon-nodes.json", import.meta.url), "utf8"));
    assert.deepEqual([...PROJECT_DESIGN_ICON_NAMES].sort(), Object.keys(nodes).sort());
    assert.equal(PROJECT_DESIGN_ICON_SET, `lucide-static ${JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).dependencies["lucide-static"]}`);
    assert.equal(lucideIconShapes("not-an-icon"), undefined);
    // Every name is one of the pinned set's, in Lucide's kebab case; an icon never holds another.
    assert.ok(PROJECT_DESIGN_ICON_COUNT > 1500 && isProjectDesignIcon("shopping-cart") && !isProjectDesignIcon("ShoppingCart") && !isProjectDesignIcon("constructor"));
    for (const markup of ["<svg data-icon=\"not-an-icon\"></svg>", "<svg data-icon=\"Arrow-Right\"></svg>", "<svg data-icon></svg>"]) {
      assert.throws(() => scan(markup), (error) => error instanceof ProjectDesignHtmlError
        && error.detail === "html, line 1: <svg data-icon>: names a Lucide icon in lowercase kebab case, such as arrow-right, shopping-cart or circle-check", markup);
    }
    assert.throws(() => scan("<svg data-icon=\"check\"><svg data-icon=\"x\"></svg></svg>"),
      (error) => error instanceof ProjectDesignHtmlError && /holds no other icon/u.test(error.detail));
    // Children an icon drops are still checked, so nothing refused elsewhere passes inside one.
    assert.throws(() => scan("<svg data-icon=\"check\"><script>alert(1)</script></svg>"), ProjectDesignHtmlError);
  });

  await assertContractCase("ADR-485/UI-175: each colour of an HTML design names an ink that reads on it: the text where it reaches 4.5:1, else white or the darkest colour", () => {
    // Words on a blue primary read in white; on a light teal they read in the text colour; the background takes the text.
    assert.deepEqual(projectDesignInks({ primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b",
      danger: "#dc2626" }), { primary: "#ffffff", background: "#0f172a", surface: "#0f172a", text: "#ffffff", muted: "#ffffff", accent: "#0f172a", danger: "#ffffff" });
    const cupcake = { primary: "#44ebd3", background: "#faf7f5", surface: "#efeae6", text: "#291334", muted: "#74647b", accent: "#ffd6a7", danger: "#fe1c55" };
    assert.equal(projectDesignInks(cupcake).primary, "#291334");
    // A dark design's words on its light text colour take its own dark background.
    assert.equal(projectDesignInks({ ...cupcake, background: "#09002f", text: "#a1b1ff" }).text, "#09002f");
  });
}
