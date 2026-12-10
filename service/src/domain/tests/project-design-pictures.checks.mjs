/**
 * Checks picture slots (ADR-488): elements marked data-picture are listed with what they show, their shape and the picture filling them;
 * a fill puts one of the project's own pictures first inside the slot, or as an img slot's own src, and the served stylesheet makes it
 * cover the slot. WebP pictures are the project's own like PNG, JPEG and GIF. ADR-489: drawn artwork is a slot too; an svg drawing
 * becomes an img of its picture, and a drawing marked role="img" hides its parts behind it.
 */

import assert from "node:assert/strict";
import {
  PROJECT_DESIGN_PICTURE_RATIOS,
  ProjectDesignError,
  editProjectDesignScreen,
  fillProjectDesignPictureSlots,
  isProjectDesignPicture,
  nearestProjectDesignPictureRatio,
  parseProjectDesignDocument,
  parseProjectDesignPictureFills,
  parseProjectDesignScreenEdit,
  projectDesignHtmlStylesheet,
  projectDesignPictureSlots,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

const HERO = "deliverable:task-7/generated-images/image-1.png";
const MUG = "deliverable:task-7/generated-images/image-2.webp";
const INPUT = `input:${"a".repeat(64)}`;

/** A shop screen with a hero slot that holds an icon, a product card slot with a favourite button, and an img slot. */
const SHOP = "<main><div class=\"art\" role=\"img\" aria-label=\"Coats &amp; boots on an autumn walk\" data-picture=\"hero\" data-ratio=\"16:9\">"
  + "<svg data-icon=\"shirt\"></svg></div><a class=\"card\" href=\"screen:shop\"><div class=\"art\" role=\"img\" aria-label=\"Enamel mug\" "
  + "data-picture=\"mug\" data-ratio=\"4:3\"><span class=\"fav\"></span></div><strong>Enamel mug</strong></a>"
  + "<img class=\"logo\" alt=\"Field and Co.\" data-picture=\"logo\" hidden></main>";

export async function verifyContract() {
  await assertContractCase("ADR-488/UI-175: a screen's slots are listed with what they show, their shape and the picture filling them", () => {
    assert.deepEqual(projectDesignPictureSlots(SHOP), [
      { slot: "hero", label: "Coats & boots on an autumn walk", ratio: "16:9" },
      { slot: "mug", label: "Enamel mug", ratio: "4:3" },
      { slot: "logo", label: "Field and Co." },
    ]);
    // A shape generate_image does not draw, or an id that is not a name, is not listed as such.
    assert.deepEqual(projectDesignPictureSlots("<div data-picture=\"Hero Image\"></div><div data-picture=\"band\" data-ratio=\"21:9\" title=\"A band\"></div>"),
      [{ slot: "band", label: "A band" }]);
    assert.deepEqual(projectDesignPictureSlots("<p>No pictures</p>"), []);
    assert.deepEqual([...PROJECT_DESIGN_PICTURE_RATIOS], ["1:1", "4:3", "3:4", "16:9", "9:16"]);
  });

  await assertContractCase("ADR-488: filling a slot puts the picture first inside it, replaces the one there on a refill, and makes an img slot's own src", () => {
    const filled = fillProjectDesignPictureSlots(SHOP, [{ slot: "hero", picture: HERO }, { slot: "mug", picture: MUG, alt: "A cream enamel mug" },
      { slot: "logo", picture: INPUT }], "shop");
    assert.ok(filled.includes(`data-ratio="16:9"><img src="${HERO}" alt="Coats &amp; boots on an autumn walk" data-picture-fill><svg data-icon="shirt">`),
      "the hero's picture comes before its placeholder icon, with the slot's label as alt");
    assert.ok(filled.includes(`data-ratio="4:3"><img src="${MUG}" alt="A cream enamel mug" data-picture-fill><span class="fav"></span>`),
      "the favourite button stays in the slot after the picture");
    assert.ok(filled.includes(`<img class="logo" data-picture="logo" hidden src="${INPUT}" alt="Field and Co.">`), "an img slot keeps its attributes");
    assert.deepEqual(projectDesignPictureSlots(filled).map(({ slot, picture }) => [slot, picture]), [["hero", HERO], ["mug", MUG], ["logo", INPUT]]);
    // A refill replaces the picture, never adds a second.
    const again = fillProjectDesignPictureSlots(filled, [{ slot: "hero", picture: INPUT }], "shop");
    assert.equal(again.match(/data-picture-fill/gu).length, 2);
    assert.equal(projectDesignPictureSlots(again)[0].picture, INPUT);
  });

  await assertContractCase("ADR-488: a slot the screen lacks, holds twice or cannot fill is refused by place; the slots it has are named", () => {
    rejects(() => fillProjectDesignPictureSlots(SHOP, [{ slot: "boots", picture: HERO }], "shop"), "DESIGN_PICTURE_SLOT_NOT_FOUND",
      "pictures[0].slot: screen shop has no slot boots; its slots are hero, mug, logo");
    rejects(() => fillProjectDesignPictureSlots("<p>Text</p>", [{ slot: "hero", picture: HERO }], "about"), "DESIGN_PICTURE_SLOT_NOT_FOUND",
      "pictures[0].slot: screen about has no picture slots; mark one with data-picture=\"<id>\" on the element the picture fills");
    rejects(() => fillProjectDesignPictureSlots("<div data-picture=\"hero\"></div><div data-picture=\"hero\"></div>", [{ slot: "hero", picture: HERO }], "home"),
      "DESIGN_PICTURE_SLOT_AMBIGUOUS", "pictures[0].slot: 2 elements of screen home are slot hero; each slot's id is unique");
    for (const element of ["<input data-picture=\"hero\">", "<table data-picture=\"hero\"><tr><td>x</td></tr></table>", "<ul data-picture=\"hero\"><li>x</li></ul>"]) {
      rejects(() => fillProjectDesignPictureSlots(element, [{ slot: "hero", picture: HERO }], "home"), "DESIGN_PICTURE_SLOT_INVALID");
    }
  });

  await assertContractCase("ADR-488/NFR-SEC-001: a fill names one of the project's own pictures, PNG, JPEG, GIF or WebP, never an address, each slot once", () => {
    assert.deepEqual(parseProjectDesignPictureFills([{ slot: "hero", picture: HERO }, { slot: "mug", picture: MUG, alt: "Mug" }]),
      [{ slot: "hero", picture: HERO }, { slot: "mug", picture: MUG, alt: "Mug" }]);
    for (const picture of ["https://example.com/a.png", "data:image/png;base64,AAAA", "deliverable:task-7/x.svg", "deliverable:task-7/../x.png", "input:abc"]) {
      rejects(() => parseProjectDesignPictureFills([{ slot: "hero", picture }]), "DESIGN_EDIT_INVALID");
    }
    rejects(() => parseProjectDesignPictureFills([{ slot: "hero", picture: HERO }, { slot: "hero", picture: MUG }]), "DESIGN_EDIT_INVALID",
      "pictures[1].slot: each slot once in a call");
    rejects(() => parseProjectDesignPictureFills([{ slot: "hero", picture: HERO, alt: "a\u0007b" }]), "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignPictureFills([{ slot: "hero", picture: HERO, src: HERO }]), "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignPictureFills([]), "DESIGN_EDIT_INVALID");
    // WebP is one of the project's pictures, in markup and styles alike.
    assert.equal(isProjectDesignPicture(MUG), true);
    const styled = parseProjectDesignDocument({ format: "html", title: "Shop", tokens: {}, css: `.hero { background: url("${MUG}") center / cover; }`,
      screens: [{ id: "shop", title: "Shop", html: `<img src="${MUG}" alt="Mug">` }] });
    assert.equal(styled.screens[0].html, `<img src="${MUG}" alt="Mug">`);
  });

  await assertContractCase("ADR-487/ADR-488: an edit fills slots through the scanner, after its replacements in the same screen", () => {
    const document = parseProjectDesignDocument({ format: "html", title: "Shop", tokens: {}, screens: [{ id: "shop", title: "Shop", html: SHOP }] });
    const edited = editProjectDesignScreen(document, parseProjectDesignScreenEdit({ screen: "shop",
      edits: [{ old_str: "aria-label=\"Enamel mug\"", new_str: "aria-label=\"Stoneware mug\"" }], pictures: [{ slot: "mug", picture: MUG }] }));
    assert.deepEqual(projectDesignPictureSlots(edited.screens[0].html).find(({ slot }) => slot === "mug"),
      { slot: "mug", label: "Stoneware mug", ratio: "4:3", picture: MUG });
    assert.ok(edited.screens[0].html.includes(`<img src="${MUG}" alt="Stoneware mug" data-picture-fill>`));
    // A slot an edit marks fills in the same call.
    const marked = editProjectDesignScreen(document, parseProjectDesignScreenEdit({ screen: "shop", edits: [{ old_str: "<strong>Enamel mug</strong>",
      new_str: "<strong>Enamel mug</strong><span class=\"swatch\" role=\"img\" aria-label=\"The mug in cream\" data-picture=\"swatch\" data-ratio=\"1:1\"></span>" }],
    pictures: [{ slot: "swatch", picture: HERO }] }));
    assert.deepEqual(projectDesignPictureSlots(marked.screens[0].html).find(({ slot }) => slot === "swatch"),
      { slot: "swatch", label: "The mug in cream", ratio: "1:1", picture: HERO });
  });

  await assertContractCase("ADR-488: a filled slot covers its box: the served stylesheet positions the slot, puts its picture behind its content and hides the placeholder icon", () => {
    const stylesheet = projectDesignHtmlStylesheet({ colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b",
      accent: "#f59e0b", danger: "#dc2626" }, font: "sans", radius: 8, spacing: 8 }, ".art { position: absolute; }");
    assert.match(stylesheet, /:where\(\[data-picture\]:has\(> img\[data-picture-fill\]\)\) \{ position: relative; isolation: isolate; \}/u);
    assert.match(stylesheet, /\[data-picture\] > img\[data-picture-fill\] \{ position: absolute; inset: 0; z-index: -1; display: block; width: 100%; height: 100%; max-width: none; object-fit: cover; border-radius: inherit; \}/u);
    assert.match(stylesheet, /\[data-picture\] > img\[data-picture-fill\] ~ svg\[data-icon\] \{ display: none; \}/u);
    assert.ok(stylesheet.indexOf("data-picture-fill") < stylesheet.indexOf(".art { position: absolute; }"), "the design's own styles come after and may place the slot");
  });

  await assertContractCase("ADR-489/UI-175: an svg drawing slot is open until filled, then an img of its picture with the drawing's classes, id and data attributes", () => {
    const drawing = "<section><svg class=\"tent-art\" id=\"tent\" viewBox=\"0 0 600 350\" preserveAspectRatio=\"xMidYMid slice\" role=\"img\" "
      + "aria-label=\"A green dome tent on a rocky shelf\" data-picture=\"tent\" data-ratio=\"16:9\" width=\"600\" height=\"100%\">"
      + "<rect width=\"600\" height=\"350\" class=\"sky\"></rect><svg x=\"10\"><circle r=\"4\"></circle></svg><path d=\"M0 0h10\"></path></svg><p>After</p></section>";
    assert.deepEqual(projectDesignPictureSlots(drawing), [{ slot: "tent", label: "A green dome tent on a rocky shelf", ratio: "16:9" }]);
    const filled = fillProjectDesignPictureSlots(drawing, [{ slot: "tent", picture: HERO }], "catalog");
    // The whole drawing, nested drawing included, gives way; its size stays when it is a number of pixels, its shape as an aspect ratio,
    // and its label is the alt.
    assert.equal(filled, `<section><img class="tent-art" id="tent" data-picture="tent" data-ratio="16:9" width="600" style="aspect-ratio: 600 / 350" `
      + `src="${HERO}" alt="A green dome tent on a rocky shelf"><p>After</p></section>`);
    assert.equal(fillProjectDesignPictureSlots("<svg style=\"max-width: 40rem;\" viewBox=\"0 0 390 175\" role=\"img\" aria-label=\"Tide chart\" data-picture=\"tide\"></svg>",
      [{ slot: "tide", picture: HERO }], "home"), `<img style="max-width: 40rem; aspect-ratio: 390 / 175" data-picture="tide" src="${HERO}" alt="Tide chart">`,
    "a style the drawing had stays, with its shape after");
    assert.deepEqual(projectDesignPictureSlots(filled), [{ slot: "tent", label: "A green dome tent on a rocky shelf", ratio: "16:9", picture: HERO }]);
    assert.equal(parseProjectDesignDocument({ format: "html", title: "Shop", tokens: {}, screens: [{ id: "catalog", title: "Catalog", html: filled }] })
      .screens[0].html, filled, "the scanner takes the picture as any img");
    // Filled again, it is an img slot whose picture changes; an icon marked as a slot loses its icon name; a drawing that never ends is refused.
    assert.equal(projectDesignPictureSlots(fillProjectDesignPictureSlots(filled, [{ slot: "tent", picture: INPUT }], "catalog"))[0].picture, INPUT);
    assert.equal(fillProjectDesignPictureSlots("<svg data-icon=\"star\" data-picture=\"badge\" aria-label=\"Star\"></svg>", [{ slot: "badge", picture: HERO }], "home"),
      `<img data-picture="badge" src="${HERO}" alt="Star">`);
    rejects(() => fillProjectDesignPictureSlots("<svg data-picture=\"tent\" role=\"img\" aria-label=\"Tent\"><rect></rect>", [{ slot: "tent", picture: HERO }], "home"),
      "DESIGN_PICTURE_SLOT_INVALID", "pictures[0].slot: slot tent is an svg drawing that never ends");
    rejects(() => fillProjectDesignPictureSlots("<svg><g data-picture=\"tent\"></g></svg>", [{ slot: "tent", picture: HERO }], "home"), "DESIGN_PICTURE_SLOT_INVALID",
      "pictures[0].slot: slot tent is a <g>, which cannot hold a picture; mark an element that holds content, an img or an svg drawing");
  });

  await assertContractCase("ADR-489/UI-175: a drawing marked role=\"img\" takes its picture first inside it and keeps its parts for its size; a new alt renames only a picture", () => {
    const plan = "<figure><div class=\"drawing\" role=\"img\" aria-label=\"A courtyard plan\" data-picture=\"plan\" data-ratio=\"4:3\"><div class=\"block\"></div>"
      + "<span class=\"tree\"></span></div><figcaption>Plan</figcaption><a class=\"cover\" href=\"screen:article\" aria-label=\"Read the story\" data-picture=\"cover\" "
      + "data-ratio=\"16:9\"></a></figure>";
    const filled = fillProjectDesignPictureSlots(plan, [{ slot: "plan", picture: HERO, alt: "Morning light in the courtyard" },
      { slot: "cover", picture: MUG, alt: "Benches under the arcade" }], "home");
    assert.ok(filled.startsWith(`<figure><div class="drawing" role="img" aria-label="Morning light in the courtyard" data-picture="plan" data-ratio="4:3">`
      + `<img src="${HERO}" alt="Morning light in the courtyard" data-picture-fill><div class="block"></div><span class="tree"></span></div>`), filled);
    assert.ok(filled.includes(`<a class="cover" href="screen:article" aria-label="Read the story" data-picture="cover" data-ratio="16:9">`
      + `<img src="${MUG}" alt="Benches under the arcade" data-picture-fill></a>`), "a link keeps the name it is followed by");
    assert.deepEqual(projectDesignPictureSlots(filled).map(({ slot, label }) => [slot, label]), [["plan", "Morning light in the courtyard"], ["cover", "Read the story"]]);
  });

  await assertContractCase("ADR-489: the served stylesheet hides a filled drawing's parts and pseudo-elements, and an img slot covers its box", () => {
    const stylesheet = projectDesignHtmlStylesheet({ colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b",
      accent: "#f59e0b", danger: "#dc2626" }, font: "sans", radius: 8, spacing: 8 }, "");
    assert.ok(stylesheet.includes("[data-picture][role='img'] > img[data-picture-fill] ~ * { visibility: hidden; }"));
    assert.ok(stylesheet.includes("[data-picture][role='img']:has(> img[data-picture-fill])::before, [data-picture][role='img']:has(> img[data-picture-fill])::after { visibility: hidden; }"));
    assert.ok(stylesheet.includes(":where(img[data-picture]) { object-fit: cover; }"));
  });

  await assertContractCase("ADR-488: the importer's shape is the nearest a picture's size, and a strip such as a logo has none", () => {
    assert.deepEqual([[1200, 800], [1920, 1080], [1080, 1920], [900, 900], [600, 450], [229, 39], [135, 40], [40, 300]]
      .map(([width, height]) => nearestProjectDesignPictureRatio(width, height)), ["4:3", "16:9", "9:16", "1:1", "4:3", undefined, undefined, undefined]);
    assert.equal(nearestProjectDesignPictureRatio(0, 10), undefined);
  });
}
