/**
 * Checks project designs (ADR-360): screens of catalog blocks on the design's tokens, canonical form, bounded validation, revisions, removal and
 * replay; ADR-389 stage B: components the screens share and the project's own images; ADR-403: the richer look.
 */

import assert from "node:assert/strict";
import { PointedElementError, parseProjectPointedElement, parseProjectPreviewFocus, pointedElementNote,
  PROJECT_DESIGN_BLOCK_TYPES,
  PROJECT_DESIGN_DEFAULT_TOKENS,
  PROJECT_DESIGN_EVENT_SCHEMA,
  PROJECT_DESIGN_ICONS,
  PROJECT_DESIGN_LIMITS,
  ProjectDesignError,
  latestProjectDesigns,
  parseProjectDesignDocument,
  parseProjectDesignFocus,
  parseProjectDesignImage,
  parseProjectDesignName,
  projectDesignAggregateId,
  projectDesignBlockLinks,
  projectDesignBlocks,
  projectDesignHasFocus,
  projectDesignImageAddress,
  projectDesignImages,
  projectDesignLinkWarnings,
  projectDesignPayload,
  projectDesignScreenAreas,
  projectDesignScreenContents,
  projectDesignScreenImages,
  removeProjectDesign,
  replayProjectDesign,
  saveProjectDesign,
  writeProjectDesignScreen,
} from "../../../dist/domain/index.js";
import { FakeProjectDesignFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const agent = { kind: "agent", id: "agent:lead" };
const human = { kind: "human", id: "human:owner" };

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

/** A design of one screen holding these blocks. */
function oneScreen(content) {
  return { title: "One", screens: [{ id: "home", title: "Home", content }] };
}

/** Blocks nested `depth` deep: Stacks around a Heading, or around an empty Stack when `leaf` is false. */
function nested(depth, leaf = true) {
  let block = leaf ? { type: "Heading", props: { id: `b${depth}`, text: "Deepest" } } : { type: "Stack", props: { id: `b${depth}` } };
  for (let level = depth - 1; level >= 1; level -= 1) block = { type: "Stack", props: { id: `b${level}`, content: [block] } };
  return oneScreen([block]);
}

/** Verifies the design document and its transitions. */
export async function verifyContract() {
  const designs = new FakeProjectDesignFactory();
  const coordinates = (name, projectId = "project-1") => ({ aggregateId: projectDesignAggregateId(projectId, name), tenantId: "tenant-1", projectId, name });

  await assertContractCase("UI-175: a design keeps its screens and blocks in canonical form: full tokens, lowercase colors, and defaults omitted", () => {
    const game = parseProjectDesignDocument(designs.gameScreens());
    assert.equal(game.title, "Emberfall screens");
    assert.equal(game.summary, "The title screen and the in-game HUD.");
    // The design names five colors; the other two, and the spacing, come from the defaults.
    assert.deepEqual(game.tokens, {
      colors: { primary: "#f97316", background: "#0b1020", surface: "#151b2e", text: "#f8fafc", muted: "#94a3b8", accent: "#f59e0b", danger: "#dc2626" },
      font: "rounded", radius: 12, spacing: 8,
    });
    assert.deepEqual(game.screens[0], { id: "title", title: "Title screen", content: [
      { type: "Stack", props: { id: "title-stack", gap: 4, padding: 12, align: "center", content: [
        { type: "Heading", props: { id: "game-name", text: "Emberfall", align: "center", color: "primary" } },
        { type: "Text", props: { id: "tagline", text: "A cozy dungeon for short evenings.", color: "muted", align: "center" } },
        { type: "Button", props: { id: "play", label: "Play", size: "large" } },
        { type: "Button", props: { id: "settings", label: "Settings", variant: "quiet" } },
      ] } },
    ] });
    assert.deepEqual(game.screens[1].content, [
      { type: "Stack", props: { id: "hud-bar", direction: "row", padding: 3, justify: "between", background: "surface", content: [
        { type: "Stat", props: { id: "score", label: "Score", value: "1,200" } },
        { type: "Progress", props: { id: "health", label: "Health", value: 72, color: "danger" } },
        { type: "Badge", props: { id: "floor", text: "Floor 3", tone: "info" } },
      ] } },
      { type: "Image", props: { id: "map", alt: "The dungeon floor, seen from above" } },
    ]);
    // A design without tokens takes the defaults, and a phone screen names its device.
    const signIn = parseProjectDesignDocument(designs.signIn());
    assert.deepEqual(signIn.tokens, PROJECT_DESIGN_DEFAULT_TOKENS);
    assert.equal(signIn.screens[0].device, "phone");
    assert.deepEqual(signIn.screens[0].content[1].props, { id: "form", padding: 6, elevated: true, content: [
      { type: "Heading", props: { id: "welcome", text: "Welcome back", level: 2 } },
      { type: "Input", props: { id: "email", label: "Email", placeholder: "you@example.com", kind: "email" } },
      { type: "Input", props: { id: "password", label: "Password", kind: "password" } },
      { type: "Toggle", props: { id: "remember", label: "Remember me", kind: "checkbox" } },
      { type: "Button", props: { id: "submit", label: "Sign in", fullWidth: true } },
    ] });
    // A desktop screen leaves its device out.
    assert.equal(Object.hasOwn(parseProjectDesignDocument({ ...designs.signIn(), screens: [{ ...designs.signIn().screens[0], device: "desktop" }] }).screens[0], "device"), false);
    // Canonical form reads back as itself.
    for (const document of [designs.gameScreens(), designs.signIn(), designs.settings()]) {
      const canonical = parseProjectDesignDocument(document);
      assert.deepEqual(parseProjectDesignDocument(structuredClone(canonical)), canonical);
    }
  });

  await assertContractCase("UI-175: every catalog block validates, a choice names one of its own list, and a Text block keeps its paragraphs", () => {
    const settings = parseProjectDesignDocument(designs.settings());
    assert.equal(settings.screens[0].device, "tablet");
    assert.deepEqual(settings.screens[0].content, [
      { type: "Tabs", props: { id: "sections", items: ["General", "Sound", "Account"], active: "Sound" } },
      { type: "Grid", props: { id: "cards", gap: 3, content: [
        { type: "Card", props: { id: "volume", content: [
          { type: "Select", props: { id: "quality", label: "Quality", options: ["Low", "High"], value: "High" } },
          { type: "Toggle", props: { id: "music", label: "Music", on: true } },
        ] } },
        { type: "Card", props: { id: "devices", background: "background", content: [
          { type: "List", props: { id: "outputs", items: [{ title: "Speakers", detail: "Built in" }, { title: "Headphones" }], dividers: false } },
        ] } },
      ] } },
      { type: "Divider", props: { id: "rule" } },
      { type: "Spacer", props: { id: "gap", size: 6 } },
      { type: "Text", props: { id: "note", text: "Changes apply at once.\nSome need a restart.", size: "small", weight: "medium" } },
    ]);
    // The fixtures use every block in the catalog, ADR-389's dashboard and checkout the blocks it added, the storefront Component blocks, and
    // ADR-390's phone app the Map and Rating, some of them in its screens' bars.
    const used = new Set([designs.gameScreens(), designs.signIn(), designs.settings(), designs.dashboard(), designs.checkout(), designs.storefront(), designs.phoneApp()]
      .flatMap((document) => { const parsed = parseProjectDesignDocument(document);
        return [...parsed.screens.flatMap(projectDesignScreenContents), ...(parsed.components ?? []).map(({ content }) => content)]
          .flatMap((content) => projectDesignBlocks(content).map(({ block }) => block.type)); }));
    assert.deepEqual([...used].sort(), [...PROJECT_DESIGN_BLOCK_TYPES].sort());
    // Text is trimmed, Windows line endings read as line breaks, and a choice matches its trimmed list.
    const tidy = parseProjectDesignDocument(oneScreen([
      { type: "Text", props: { id: "body", text: "  First line\r\nSecond\tline  " } },
      { type: "Tabs", props: { id: "tabs", items: [" One ", "Two"], active: " One" } },
      { type: "NavBar", props: { id: "bar", title: "Ledger", items: [] } },
      { type: "Stack", props: { id: "panel", background: "none", rounded: false, content: [] } },
    ]));
    assert.deepEqual(tidy.screens[0].content.map(({ props }) => props), [
      { id: "body", text: "First line\nSecond\tline" },
      { id: "tabs", items: ["One", "Two"], active: "One" },
      // An empty list and a default are left out.
      { id: "bar", title: "Ledger" },
      { id: "panel", content: [] },
    ]);
    // Blocks list depth first with their depth.
    assert.deepEqual(projectDesignBlocks(parseProjectDesignDocument(designs.signIn()).screens[0].content).map(({ block, depth }) => `${depth}:${block.props.id}`),
      ["0:nav", "0:form", "1:welcome", "1:email", "1:password", "1:remember", "1:submit"]);
  });

  await assertContractCase("UI-175/NFR-SEC-001: a block design carries no URLs, scripts, HTML or CSS: unknown fields and properties are refused and the hint lists what is allowed", () => {
    const image = (props) => oneScreen([{ type: "Image", props: { id: "hero", alt: "Hero", ...props } }]);
    rejects(() => parseProjectDesignDocument(image({ src: "https://example.com/a.png" })), "DESIGN_PROP_UNKNOWN", "screens[0].content[0].props.src: an Image takes alt, ratio, image, corners, shadow");
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Heading", props: { id: "h", text: "Hi", html: "<b>Hi</b>" } }])), "DESIGN_PROP_UNKNOWN",
      "screens[0].content[0].props.html: a Heading takes text, level, align, color, size, weight, uppercase, tracking");
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Divider", props: { id: "d", style: "color: red" } }])), "DESIGN_PROP_UNKNOWN",
      "screens[0].content[0].props.style: a Divider takes no properties");
    // A leaf holds no blocks.
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Button", props: { id: "b", label: "Go", content: [] } }])), "DESIGN_PROP_UNKNOWN");
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Heading", props: { id: "h", text: "Hi" }, css: ".h{}" }])), "DESIGN_FIELD_UNKNOWN",
      "screens[0].content[0].css: not a field; screens[0].content[0] takes type, props");
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Script", props: { id: "s" } }])), "DESIGN_BLOCK_TYPE_INVALID",
      `screens[0].content[0].type: one of ${PROJECT_DESIGN_BLOCK_TYPES.join(", ")}`);
    // Names inherited from Object are not blocks or properties.
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "constructor", props: { id: "c" } }])), "DESIGN_BLOCK_TYPE_INVALID");
    rejects(() => parseProjectDesignDocument(JSON.parse('{"title":"One","screens":[{"id":"home","title":"Home","content":[{"type":"Divider","props":{"id":"d","__proto__":{"x":1}}}]}]}')),
      "DESIGN_PROP_UNKNOWN");
    // ADR-404: the hint names the format, since an HTML design is where markup and styles go.
    rejects(() => parseProjectDesignDocument({ ...designs.signIn(), stylesheet: "body{}" }), "DESIGN_FIELD_UNKNOWN",
      "design.stylesheet: not a field; design takes format, title, summary, wireframe, tokens, theme, themeSuggestions, screens, components");
    // A color names a token; a raw color is refused.
    rejects(() => parseProjectDesignDocument(oneScreen([{ type: "Heading", props: { id: "h", text: "Hi", color: "#ff0000" } }])), "DESIGN_PROP_INVALID",
      "screens[0].content[0].props.color: a token color, primary, background, surface, text, muted, accent, danger");
  });

  await assertContractCase("UI-175/FR-TOOL-001: an invalid document is refused with a code that names the problem", () => {
    const game = designs.gameScreens();
    const screen = game.screens[0];
    const block = (props, type = "Heading") => oneScreen([{ type, props: { id: "b", ...props } }]);
    const cases = [
      ["a design", "DESIGN_INVALID"],
      [{ ...game, title: "" }, "DESIGN_TITLE_INVALID"],
      [{ ...game, title: "x".repeat(PROJECT_DESIGN_LIMITS.title + 1) }, "DESIGN_TITLE_INVALID"],
      [{ ...game, title: "Two\nlines" }, "DESIGN_TITLE_INVALID"],
      [{ ...game, summary: "Two\nlines" }, "DESIGN_SUMMARY_INVALID"],
      [{ ...game, tokens: "dark" }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { shadow: 2 } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { colors: { brand: "#000000" } } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { colors: { primary: "orange" } } }, "DESIGN_COLOR_INVALID"],
      [{ ...game, tokens: { colors: { primary: "#fff" } } }, "DESIGN_COLOR_INVALID"],
      [{ ...game, tokens: { font: "comic" } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { radius: 25 } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { radius: 1.5 } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, tokens: { spacing: 1 } }, "DESIGN_TOKENS_INVALID"],
      [{ ...game, screens: [] }, "DESIGN_SCREENS_INVALID"],
      [{ ...game, screens: "home" }, "DESIGN_SCREENS_INVALID"],
      [{ ...game, screens: Array.from({ length: PROJECT_DESIGN_LIMITS.screens + 1 }, (_, index) => ({ ...screen, id: `s${index}` })) }, "DESIGN_SCREEN_LIMIT"],
      [{ ...game, screens: ["home"] }, "DESIGN_SCREEN_INVALID"],
      [{ ...game, screens: [{ ...screen, id: "Home" }] }, "DESIGN_SCREEN_ID_INVALID"],
      [{ ...game, screens: [screen, { ...screen, title: "Again" }] }, "DESIGN_SCREEN_DUPLICATE"],
      [{ ...game, screens: [{ ...screen, title: undefined }] }, "DESIGN_SCREEN_TITLE_INVALID"],
      [{ ...game, screens: [{ ...screen, device: "watch" }] }, "DESIGN_DEVICE_INVALID"],
      [{ ...game, screens: [{ ...screen, background: "dark" }] }, "DESIGN_FIELD_UNKNOWN"],
      [{ ...game, screens: [{ ...screen, content: "blocks" }] }, "DESIGN_BLOCKS_INVALID"],
      [oneScreen(["Heading"]), "DESIGN_BLOCK_INVALID"],
      [oneScreen([{ type: "Heading", props: "Hi" }]), "DESIGN_BLOCK_INVALID"],
      [block({ id: "1st", text: "Hi" }), "DESIGN_BLOCK_ID_INVALID"],
      [oneScreen([{ type: "Heading", props: { text: "Hi" } }]), "DESIGN_BLOCK_ID_INVALID"],
      [oneScreen([{ type: "Stack", props: { id: "a", content: [{ type: "Divider", props: { id: "a" } }] } }]), "DESIGN_BLOCK_DUPLICATE"],
      [block({}), "DESIGN_PROP_INVALID"],
      [block({ text: "x".repeat(161) }), "DESIGN_PROP_INVALID"],
      [block({ text: "Hi", level: 5 }), "DESIGN_PROP_INVALID"],
      [block({ text: "Hi", level: 1.5 }), "DESIGN_PROP_INVALID"],
      [block({ text: "Hi", align: "justify" }), "DESIGN_PROP_INVALID"],
      [block({ padding: 4, elevated: "yes" }, "Card"), "DESIGN_PROP_INVALID"],
      // Only a Stack may have no background.
      [block({ background: "none" }, "Card"), "DESIGN_PROP_INVALID"],
      [block({ items: ["One"] }, "Tabs"), "DESIGN_PROP_INVALID"],
      [block({ items: ["One", "One"] }, "Tabs"), "DESIGN_PROP_INVALID"],
      [block({ items: ["One", "Two"], active: "Three" }, "Tabs"), "DESIGN_PROP_INVALID"],
      [block({ title: "Ledger", active: "Help" }, "NavBar"), "DESIGN_PROP_INVALID"],
      [block({ title: "Ledger", items: Array.from({ length: 9 }, (_, index) => `Item ${index}`) }, "NavBar"), "DESIGN_PROP_INVALID"],
      [block({ label: "Quality" }, "Select"), "DESIGN_PROP_INVALID"],
      [block({ label: "Health" }, "Progress"), "DESIGN_PROP_INVALID"],
      [block({ value: 101 }, "Progress"), "DESIGN_PROP_INVALID"],
      [block({ items: [] }, "List"), "DESIGN_PROP_INVALID"],
      [block({ items: [{ title: "Row", href: "https://example.com" }] }, "List"), "DESIGN_FIELD_UNKNOWN"],
      [block({ items: [{ detail: "No title" }] }, "List"), "DESIGN_PROP_INVALID"],
    ];
    for (const [document, code] of cases) rejects(() => parseProjectDesignDocument(document), code);
    rejects(() => parseProjectDesignDocument(block({ text: "Two\nlines" })), "DESIGN_PROP_INVALID", "screens[0].content[0].props.text: text of 1 to 160 characters on one line");
    rejects(() => parseProjectDesignDocument(block({ text: "Hi", level: 5 })), "DESIGN_PROP_INVALID", "screens[0].content[0].props.level: a whole number from 1 to 4");
    rejects(() => parseProjectDesignDocument(block({ label: "Quality" }, "Select")), "DESIGN_PROP_INVALID", "screens[0].content[0].props.options: required for a Select");
    assert.equal(parseProjectDesignName("checkout"), "checkout");
    for (const name of ["", "Checkout", "-flow", "a".repeat(41), "a/b", 7]) rejects(() => parseProjectDesignName(name), "DESIGN_NAME_INVALID");
  });

  await assertContractCase("ADR-389/UI-175: the grown catalog keeps canonical form: a wireframe flag, tables with ragged rows, charts, icons and links to screens", () => {
    const dashboard = parseProjectDesignDocument(designs.dashboard());
    assert.equal(dashboard.wireframe, true);
    // A wireframe that is turned off leaves no flag, so a document saved before ADR-389 reads as it did.
    assert.equal(Object.hasOwn(parseProjectDesignDocument(designs.dashboard({ wireframe: false })), "wireframe"), false);
    assert.equal(Object.hasOwn(parseProjectDesignDocument(designs.signIn()), "wireframe"), false);
    const [top, body] = dashboard.screens[0].content;
    assert.deepEqual(top.props.links, [{ item: "Orders", goesTo: "orders" }]);
    const [side, main] = body.props.content;
    // Defaults are left out: a medium icon, a column Stack, a surface Sidebar.
    assert.deepEqual(side.props, { id: "side", width: "narrow", content: [
      { type: "Avatar", props: { id: "me", name: "Ada Lovelace", size: "small" } },
      { type: "Link", props: { id: "to-orders", text: "Orders", goesTo: "orders" } },
      { type: "Icon", props: { id: "help", name: "help", size: "small", color: "muted" } },
    ] });
    assert.deepEqual(main.props.content[2].props, { id: "weekly", kind: "line", title: "Sales this week", values: [30, 45, 40, 60, 75, 70, 90],
      labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] });
    // A table row keeps one cell per column; trailing empty cells are left out, but a row keeps its first cell.
    assert.deepEqual(dashboard.screens[1].content[1].props.rows, [["#1042", "Grace Hopper", "$120"], ["#1043", "Alan Turing"], ["#1044"]]);
    assert.deepEqual(dashboard.screens[1].content[3].props, { id: "export", label: "Export", variant: "secondary", icon: "download" });
    const checkout = parseProjectDesignDocument(designs.checkout());
    assert.deepEqual(checkout.screens[0].content[1].props.items[0], { title: "Coffee beans", detail: "$18", goesTo: "pay" });
    assert.deepEqual(checkout.screens[1].content[0].props, { id: "payment", title: "Payment", submit: "Pay $22", cancel: "Back", goesTo: "done", content: [
      { type: "Radio", props: { id: "method", label: "Pay with", options: ["Card", "Bank transfer"], value: "Card", direction: "row" } },
      { type: "Slider", props: { id: "tip", label: "Tip", value: 15 } },
    ] });
    for (const document of [designs.dashboard(), designs.checkout()]) {
      const canonical = parseProjectDesignDocument(document);
      assert.deepEqual(parseProjectDesignDocument(structuredClone(canonical)), canonical);
    }
    // Each block names the screens it goes to, with the property that names each.
    assert.deepEqual(projectDesignBlockLinks(top), [{ at: "links[0].goesTo", goesTo: "orders" }]);
    assert.deepEqual(projectDesignBlockLinks(checkout.screens[0].content[1]), [{ at: "items[0].goesTo", goesTo: "pay" }]);
    assert.deepEqual(projectDesignBlockLinks(checkout.screens[0].content[2]), [{ at: "goesTo", goesTo: "pay" }]);
    assert.equal(PROJECT_DESIGN_ICONS.length, 68);
  });

  await assertContractCase("ADR-389/UI-175/FR-TOOL-001: properties that bound each other are checked together, and every refusal names what the block takes", () => {
    const block = (props, type) => oneScreen([{ type, props: { id: "b", ...props } }]);
    const cases = [
      [block({ pages: 3, current: 4 }, "Pagination"), "screens[0].content[0].props.current: a page from 1 to 3"],
      [block({ current: 6 }, "Pagination"), "screens[0].content[0].props.current: a page from 1 to 5"],
      [block({ items: [{ title: "One" }], open: 2 }, "Accordion"), "screens[0].content[0].props.open: 0 for none, or a row from 1 to 1"],
      [block({ items: [{ title: "One", goesTo: "home" }] }, "Accordion"), "screens[0].content[0].props.items[0].goesTo: not a field; screens[0].content[0].props.items[0] takes title, detail"],
      [block({ values: [1, 2], labels: ["a", "b", "c"] }, "Chart"), "screens[0].content[0].props.labels: at most one label for each value"],
      [block({ values: [1] }, "Chart"), "screens[0].content[0].props.values: a list of 2 to 12 whole numbers from 0 to 100"],
      [block({ values: [1, 101] }, "Chart"), "screens[0].content[0].props.values: a list of 2 to 12 whole numbers from 0 to 100"],
      [block({ columns: ["A", "B"], rows: [["1", "2", "3"]] }, "Table"), "screens[0].content[0].props.rows[0]: a list of 1 to 2 cells, one per column"],
      [block({ columns: ["A"], rows: [[]] }, "Table"), "screens[0].content[0].props.rows[0]: a list of 1 to 1 cells, one per column"],
      [block({ columns: ["A"], rows: [["Two\nlines"]] }, "Table"), "screens[0].content[0].props.rows[0][0]: text of 1 to 60 characters on one line"],
      [block({ size: "small" }, "Icon"), "screens[0].content[0].props.name: required for an Icon"],
      [block({ name: "rocket" }, "Icon"), `screens[0].content[0].props.name: ${PROJECT_DESIGN_ICONS.join(", ")}`],
      [block({ label: "Go", icon: "rocket" }, "Button"), `screens[0].content[0].props.icon: none, ${PROJECT_DESIGN_ICONS.join(", ")}`],
      [block({ label: "Go", goesTo: "Check Out" }, "Button"), "screens[0].content[0].props.goesTo: a screen's id, such as checkout"],
      [block({ items: ["One", "Two"], links: [{ item: "Three", goesTo: "home" }] }, "Tabs"), "screens[0].content[0].props.links[0].item: one of its items"],
      [block({ items: ["One", "Two"], links: [{ item: "One", goesTo: "home" }, { item: "One", goesTo: "away" }] }, "Tabs"),
        "screens[0].content[0].props.links[1].item: each of its items links once"],
      [block({ items: ["One", "Two"], links: [{ item: "One", goesTo: "home", url: "https://example.com" }] }, "Breadcrumbs"),
        "screens[0].content[0].props.links[0].url: not a field; screens[0].content[0].props.links[0] takes item, goesTo"],
      [block({ options: ["Card"] }, "Radio"), "screens[0].content[0].props.options: a list of 2 to 8 texts"],
      [block({ options: ["Card", "Cash"], value: "Cheque" }, "Radio"), "screens[0].content[0].props.value: one of its options"],
      [block({ items: ["One", "Two"], current: "Three" }, "Steps"), "screens[0].content[0].props.current: one of its items"],
      [block({ title: "Sure?", src: "https://example.com" }, "Modal"), "screens[0].content[0].props.src: a Modal takes title, size, overlay, placement, content"],
      [{ ...oneScreen([]), wireframe: "yes" }, "wireframe: true or false"],
    ];
    for (const [document, detail] of cases) {
      assert.throws(() => parseProjectDesignDocument(document), (error) => error instanceof ProjectDesignError && error.detail === detail, detail);
    }
    // An empty cell, a list of no links and an empty row of labels are fine, and canonical form leaves the empty lists out.
    assert.deepEqual(parseProjectDesignDocument(oneScreen([
      { type: "Table", props: { id: "t", columns: ["A", "B"], rows: [["", "x"], [" ", ""]] } },
      { type: "NavBar", props: { id: "n", title: "App", items: ["Home"], links: [] } },
      { type: "Chart", props: { id: "c", values: [0, 100], labels: [] } },
      { type: "Pagination", props: { id: "p", pages: 1, current: 1 } },
    ])).screens[0].content.map(({ props }) => props), [
      { id: "t", columns: ["A", "B"], rows: [["", "x"], [""]] },
      { id: "n", title: "App", items: ["Home"] },
      { id: "c", values: [0, 100] },
      { id: "p", pages: 1 },
    ]);
  });

  await assertContractCase("ADR-389/UI-175: a link may name a screen not designed yet; the save keeps it and each warning says where it is", () => {
    const ahead = parseProjectDesignDocument(oneScreen([
      { type: "Button", props: { id: "go", label: "Go", goesTo: "checkout" } },
      { type: "Card", props: { id: "card", goesTo: "home", content: [{ type: "List", props: { id: "rows", items: [{ title: "Later", goesTo: "later" }] } }] } },
      { type: "Tabs", props: { id: "tabs", items: ["One", "Two"], links: [{ item: "Two", goesTo: "two" }] } },
    ]));
    assert.equal(ahead.screens[0].content[0].props.goesTo, "checkout");
    assert.deepEqual(projectDesignLinkWarnings(ahead), [
      "screens[0].content[0].props.goesTo: this design has no screen checkout yet",
      "screens[0].content[1].props.content[0].props.items[0].goesTo: this design has no screen later yet",
      "screens[0].content[2].props.links[0].goesTo: this design has no screen two yet",
    ]);
    assert.deepEqual(projectDesignLinkWarnings(parseProjectDesignDocument(designs.checkout())), []);
  });

  await assertContractCase("ADR-389/UI-175: a screen written alone joins the latest revision unless that same screen changed after the revision its writer read", () => {
    const base = parseProjectDesignDocument(designs.checkout());
    // Another writer changed the done screen after this writer read the design.
    const latest = parseProjectDesignDocument({ ...base, screens: base.screens.map((screen) => screen.id === "done"
      ? { ...screen, content: [{ type: "Heading", props: { id: "thanks", text: "Thanks!" } }] } : screen) });
    const cart = { id: "cart", title: "Your cart", device: "phone", content: [{ type: "Heading", props: { id: "h", text: "Cart", level: 2 } }] };
    const written = writeProjectDesignScreen(latest, base, cart);
    assert.deepEqual(written.screens.map(({ id, title }) => [id, title]), [["cart", "Your cart"], ["pay", "Pay"], ["done", "Done"]]);
    assert.equal(written.screens[2].content[0].props.text, "Thanks!");
    assert.deepEqual(written.screens[0].content, [{ type: "Heading", props: { id: "h", text: "Cart", level: 2 } }]);
    // A new screen joins the end, and the design's look and other screens stay.
    const receipt = writeProjectDesignScreen(latest, base, { id: "receipt", title: "Receipt", device: "desktop", content: [] });
    assert.deepEqual(receipt.screens.map(({ id }) => id), ["cart", "pay", "done", "receipt"]);
    assert.equal(Object.hasOwn(receipt.screens[3], "device"), false);
    assert.deepEqual(receipt.tokens, latest.tokens);
    // The same screen changed since the writer's read: refused, so the writer reads again and keeps those changes.
    rejects(() => writeProjectDesignScreen(latest, base, { id: "done", title: "Done", content: [] }), "DESIGN_SCREEN_CONFLICT",
      "screen done: changed after the revision you read; read the design again and keep those changes");
    // A screen added, or removed, by another writer since the read conflicts too.
    rejects(() => writeProjectDesignScreen(receipt, latest, { id: "receipt", title: "Mine", content: [] }), "DESIGN_SCREEN_CONFLICT");
    rejects(() => writeProjectDesignScreen(parseProjectDesignDocument({ ...base, screens: base.screens.slice(0, 2) }), base,
      { id: "done", title: "Done", content: [] }), "DESIGN_SCREEN_CONFLICT");
    // A refusal inside the written screen names it `screen`; the design's own limits still hold.
    rejects(() => writeProjectDesignScreen(latest, base, { ...cart, content: [{ type: "Heading", props: { id: "h" } }] }), "DESIGN_PROP_INVALID",
      "screen.content[0].props.text: required for a Heading");
    rejects(() => writeProjectDesignScreen(latest, base, { title: "No id", content: [] }), "DESIGN_SCREEN_ID_INVALID");
    rejects(() => writeProjectDesignScreen(latest, base, "cart"), "DESIGN_SCREEN_INVALID");
    const full = parseProjectDesignDocument({ ...base, screens: Array.from({ length: PROJECT_DESIGN_LIMITS.screens }, (_, index) => ({ id: `s${index}`, title: `S${index}`, content: [] })) });
    rejects(() => writeProjectDesignScreen(full, full, { id: "extra", title: "Extra", content: [] }), "DESIGN_SCREEN_LIMIT");
  });

  await assertContractCase("ADR-389 stage B/UI-175: components are parts the screens share, placed by Component blocks; a component holds none and a screen places only one the design has", () => {
    const storefront = parseProjectDesignDocument(designs.storefront());
    assert.deepEqual(storefront.components.map(({ id, title }) => [id, title]), [["header", "Header"], ["product-card", "Product card"]]);
    assert.deepEqual(storefront.screens[0].content[0], { type: "Component", props: { id: "top", use: "header" } });
    // A component reads as a screen's blocks do, in canonical form: defaults left out.
    assert.deepEqual(storefront.components[1].content[0].props.content.map(({ type }) => type), ["Image", "Heading", "Text"]);
    // No components, or an empty list, leaves the field out, so a design saved before stage B reads as it did.
    assert.equal(Object.hasOwn(parseProjectDesignDocument(designs.signIn()), "components"), false);
    assert.equal(Object.hasOwn(parseProjectDesignDocument({ ...designs.signIn(), components: [] }), "components"), false);
    // Block ids are unique within each screen and each component, not across them.
    const header = { id: "header", title: "Header", content: [{ type: "Heading", props: { id: "top", text: "Shop" } }] };
    const placing = (content, components = [header]) => ({ title: "Shop", components, screens: [{ id: "home", title: "Home", content }] });
    assert.doesNotThrow(() => parseProjectDesignDocument(placing([{ type: "Component", props: { id: "top", use: "header" } }])));
    rejects(() => parseProjectDesignDocument(placing([], [{ ...header, content: [header.content[0], { type: "Divider", props: { id: "top" } }] }])),
      "DESIGN_BLOCK_DUPLICATE", "components[0].content[1].props.id: each block's id is unique in its screen or component");
    // A screen may place a component more than once; it places only components the design has, and says which it has.
    assert.equal(parseProjectDesignDocument(placing([{ type: "Component", props: { id: "a", use: "header" } }, { type: "Component", props: { id: "b", use: "header" } }]))
      .screens[0].content.length, 2);
    rejects(() => parseProjectDesignDocument(placing([{ type: "Component", props: { id: "a", use: "footer" } }])), "DESIGN_COMPONENT_UNKNOWN",
      "screens[0].content[0].props.use: one of this design's components: header");
    rejects(() => parseProjectDesignDocument(placing([{ type: "Stack", props: { id: "s", content: [{ type: "Component", props: { id: "a", use: "footer" } }] } }], [])),
      "DESIGN_COMPONENT_UNKNOWN", "screens[0].content[0].props.content[0].props.use: this design has no components yet; add footer under components");
    // A component holds no Component blocks, so a part never contains itself.
    rejects(() => parseProjectDesignDocument(placing([], [{ ...header, content: [{ type: "Component", props: { id: "self", use: "header" } }] }])),
      "DESIGN_COMPONENT_NESTED", "components[0].content[0]: a component holds no Component blocks");
    rejects(() => parseProjectDesignDocument(placing([{ type: "Component", props: { id: "a" } }])), "DESIGN_PROP_INVALID",
      "screens[0].content[0].props.use: required for a Component");
    rejects(() => parseProjectDesignDocument(placing([{ type: "Component", props: { id: "a", use: "Header" } }])), "DESIGN_PROP_INVALID",
      "screens[0].content[0].props.use: a component's id, such as header");
    // A Component block is a leaf: the component holds the blocks.
    rejects(() => parseProjectDesignDocument(placing([{ type: "Component", props: { id: "a", use: "header", content: [] } }])), "DESIGN_PROP_UNKNOWN",
      "screens[0].content[0].props.content: a Component takes use, set");
    const cases = [
      [{ ...placing([]), components: "header" }, "DESIGN_COMPONENTS_INVALID"],
      [{ ...placing([]), components: Array.from({ length: PROJECT_DESIGN_LIMITS.components + 1 }, (_, index) => ({ ...header, id: `c${index}` })) }, "DESIGN_COMPONENT_LIMIT"],
      [{ ...placing([]), components: ["header"] }, "DESIGN_COMPONENT_INVALID"],
      [{ ...placing([]), components: [{ ...header, id: "Header" }] }, "DESIGN_COMPONENT_ID_INVALID"],
      [{ ...placing([]), components: [header, { ...header, title: "Again" }] }, "DESIGN_COMPONENT_DUPLICATE"],
      [{ ...placing([]), components: [{ ...header, title: "" }] }, "DESIGN_COMPONENT_TITLE_INVALID"],
      [{ ...placing([]), components: [{ ...header, device: "phone" }] }, "DESIGN_FIELD_UNKNOWN"],
      [{ ...placing([]), components: [{ ...header, content: "blocks" }] }, "DESIGN_BLOCKS_INVALID"],
    ];
    for (const [document, code] of cases) rejects(() => parseProjectDesignDocument(document), code);
    assert.equal(parseProjectDesignDocument({ ...placing([]), components: Array.from({ length: PROJECT_DESIGN_LIMITS.components }, (_, index) => ({ ...header, id: `c${index}` })) })
      .components.length, 20);
    // Each component holds at most 200 blocks, eight deep, as a screen does.
    const dividers = Array.from({ length: PROJECT_DESIGN_LIMITS.blocks + 1 }, (_, index) => ({ type: "Divider", props: { id: `d${index}` } }));
    rejects(() => parseProjectDesignDocument(placing([], [{ ...header, content: dividers }])), "DESIGN_BLOCK_LIMIT");
    rejects(() => parseProjectDesignDocument(placing([], [{ ...header, content: nested(PROJECT_DESIGN_LIMITS.depth + 1).screens[0].content }])), "DESIGN_DEPTH_LIMIT");
    // Links inside a component are warned about where they are, as a screen's are.
    const linked = parseProjectDesignDocument(placing([], [{ ...header, content: [{ type: "Link", props: { id: "help", text: "Help", goesTo: "help" } }] }]));
    assert.deepEqual(projectDesignLinkWarnings(linked), ["components[0].content[0].props.goesTo: this design has no screen help yet"]);
    assert.deepEqual(projectDesignLinkWarnings(storefront), []);
    // A screen written alone places the latest revision's components; the components stay as they are.
    const written = writeProjectDesignScreen(storefront, storefront, { id: "cart", title: "Cart", content: [{ type: "Component", props: { id: "top", use: "header" } }] });
    assert.deepEqual(written.components, storefront.components);
    assert.deepEqual(written.screens[2].content, [{ type: "Component", props: { id: "top", use: "header" } }]);
    rejects(() => writeProjectDesignScreen(storefront, storefront, { id: "cart", title: "Cart", content: [{ type: "Component", props: { id: "top", use: "footer" } }] }),
      "DESIGN_COMPONENT_UNKNOWN", "screen.content[0].props.use: one of this design's components: header, product-card");
  });

  await assertContractCase("ADR-389 stage B/UI-175/NFR-SEC-001: an Image shows one of the project's own pictures by reference, never a URL, and the design lists what each screen shows", () => {
    const image = (value) => oneScreen([{ type: "Image", props: { id: "hero", alt: "Hero", image: value } }]);
    const sha = "0123456789abcdef".repeat(4);
    for (const value of [`input:${sha}`, "deliverable:task-1/brand/logo.png", "deliverable:work-item:1a2b/shots/Home Page.JPG", "deliverable:t/a.jpeg",
      "deliverable:t/a.gif", "deliverable:t/.well-known/a b.png"]) {
      assert.equal(parseProjectDesignDocument(image(value)).screens[0].content[0].props.image, value);
      assert.equal(parseProjectDesignImage(value), value);
    }
    const hint = "screens[0].content[0].props.image: an image the project holds, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP";
    for (const value of ["https://example.com/a.png", "data:image/png;base64,iVBORw0KGgo=", "file:///C:/a.png", `input:${sha.toUpperCase()}`, "input:abc",
      `report:${sha}`, "deliverable:task-1/../secret.png", "deliverable:task-1/./a.png", "deliverable:task-1/a.svg", "deliverable:task-1/", "deliverable:/a.png",
      "deliverable:task-1//a.png", "deliverable:task-1/a\\b.png", "deliverable:task-1/ a.png", "deliverable:task-1/a\u0000.png", `deliverable:t/${"a".repeat(400)}.png`, 7, "",
      "deliverable:task-1/brand/.png", "deliverable:task-1/brand /a.png"]) {
      rejects(() => parseProjectDesignDocument(image(value)), "DESIGN_PROP_INVALID", hint);
    }
    // Without an image, the block is the labeled placeholder it always was.
    assert.deepEqual(parseProjectDesignDocument(oneScreen([{ type: "Image", props: { id: "hero", alt: "Hero" } }])).screens[0].content[0].props, { id: "hero", alt: "Hero" });
    // A reference is read where the artifact catalog keeps it: an Input by its id, a delivered file by its Task and path.
    assert.deepEqual(projectDesignImageAddress(`input:${sha}`), { id: `input:${sha}` });
    assert.deepEqual(projectDesignImageAddress("deliverable:work-item:1a2b/shots/Home Page.JPG"), { id: "deliverable:work-item:1a2b", path: "shots/Home Page.JPG" });
    // The design's images, each once in order, and each screen's, with those of the components it places.
    const storefront = parseProjectDesignDocument(designs.storefront());
    assert.deepEqual(projectDesignImages(storefront), [designs.heroImage, designs.logoImage, designs.photoImage]);
    assert.deepEqual(storefront.screens.map((screen) => [screen.id, projectDesignScreenImages(storefront, screen)]), [
      ["shop", [designs.logoImage, designs.photoImage]], ["product", [designs.heroImage, designs.logoImage]], ["cart", []]]);
  });

  await assertContractCase("ADR-390/UI-175: a screen pins bars to its top and bottom edges; they share its block ids, limits, links, pictures and focus", () => {
    const phone = parseProjectDesignDocument(designs.phoneApp());
    const [home, dish] = phone.screens;
    assert.deepEqual(projectDesignScreenAreas(home).map(({ area, blocks }) => [area, blocks.map(({ props }) => props.id)]),
      [["top", ["app-bar"]], ["content", ["search", "kitchens", "courier"]], ["bottom", ["tab-bar"]]]);
    assert.deepEqual(home.top, [{ type: "NavBar", props: { id: "app-bar", title: "Courier" } }]);
    assert.deepEqual(dish.bottom, [{ type: "Component", props: { id: "tab-bar", use: "tab-bar", set: { "t-home": { variant: "quiet" }, "t-dish": { variant: "primary" } } } }]);
    assert.deepEqual(parseProjectDesignDocument(structuredClone(phone)), phone);
    // An empty bar is left out, so a screen saved before ADR-390 reads as it did.
    const barred = (top, content, bottom) => ({ title: "Bars", screens: [{ id: "home", title: "Home", top, content, bottom }] });
    const plain = parseProjectDesignDocument(barred([], [], []));
    assert.deepEqual(Object.keys(plain.screens[0]), ["id", "title", "content"]);
    assert.deepEqual(projectDesignScreenAreas(plain.screens[0]).map(({ area, blocks }) => [area, blocks.length]), [["top", 0], ["content", 0], ["bottom", 0]]);
    // Block ids are unique across the bars and the content, and the screen's 200 blocks count all three.
    const dividers = (prefix, count) => Array.from({ length: count }, (_, index) => ({ type: "Divider", props: { id: `${prefix}${index}` } }));
    rejects(() => parseProjectDesignDocument(barred(dividers("a", 1), [], dividers("a", 1))), "DESIGN_BLOCK_DUPLICATE",
      "screens[0].bottom[0].props.id: each block's id is unique in its screen or component");
    assert.doesNotThrow(() => parseProjectDesignDocument(barred(dividers("t", 50), dividers("c", 100), dividers("b", 50))));
    rejects(() => parseProjectDesignDocument(barred(dividers("t", 50), dividers("c", 100), dividers("b", 51))), "DESIGN_BLOCK_LIMIT");
    rejects(() => parseProjectDesignDocument(barred("app bar", [], [])), "DESIGN_BLOCKS_INVALID", "screens[0].top: a list of blocks");
    rejects(() => parseProjectDesignDocument(barred([], [], [{ type: "Heading", props: { id: "h" } }])), "DESIGN_PROP_INVALID",
      "screens[0].bottom[0].props.text: required for a Heading");
    // A link in a bar is warned about where it is, a bar's pictures are its screen's, and a block in a bar is in view.
    const linked = parseProjectDesignDocument(barred([{ type: "Link", props: { id: "help", text: "Help", goesTo: "help" } }], [],
      [{ type: "Image", props: { id: "logo", alt: "Logo", image: designs.logoImage } }]));
    assert.deepEqual(projectDesignLinkWarnings(linked), ["screens[0].top[0].props.goesTo: this design has no screen help yet"]);
    assert.deepEqual(projectDesignScreenImages(linked, linked.screens[0]), [designs.logoImage]);
    assert.deepEqual(projectDesignImages(linked), [designs.logoImage]);
    assert.equal(projectDesignHasFocus(phone, { name: "courier", revision: 1, screenId: "home", blockId: "app-bar" }), true);
    assert.equal(projectDesignHasFocus(phone, { name: "courier", revision: 1, screenId: "home", blockId: "back" }), false);
    assert.deepEqual(projectDesignLinkWarnings(phone), []);
    // A screen written alone brings its own bars, and a refusal in a bar names it.
    const written = writeProjectDesignScreen(phone, phone, { ...designs.phoneApp().screens[1], top: [] });
    assert.equal(Object.hasOwn(written.screens[1], "top"), false);
    assert.deepEqual(written.screens[1].bottom, dish.bottom);
    rejects(() => writeProjectDesignScreen(phone, phone, { ...designs.phoneApp().screens[1], bottom: [{ type: "Component", props: { id: "tabs", use: "footer" } }] }),
      "DESIGN_COMPONENT_UNKNOWN", "screen.bottom[0].props.use: one of this design's components: tab-bar");
  });

  await assertContractCase("ADR-390/UI-175/FR-TOOL-001: a placed component changes its blocks' own properties by id; each block still passes its checks, and a stale setting is refused by name", () => {
    const tabBar = designs.phoneApp().components[0];
    const placing = (set, components = [tabBar]) => ({ title: "Tabs", components, screens: [{ id: "home", title: "Home",
      bottom: [{ type: "Component", props: { id: "here", use: "tab-bar", ...(set === undefined ? {} : { set }) } }] }] });
    const placed = (set, components) => parseProjectDesignDocument(placing(set, components)).screens[0].bottom[0].props;
    // Settings follow the component's block order and each block's property order. A setting equal to the component's, and an empty
    // entry, are left out; a setting back to a default the component overrides is kept.
    assert.deepEqual(placed({ "t-dish": { variant: "primary", label: " Orders " }, "t-home": { variant: "quiet", size: "small" }, tabs: {} }).set,
      { "t-home": { variant: "quiet" }, "t-dish": { label: "Orders", variant: "primary" } });
    assert.deepEqual(placed({ tabs: { padding: 0 } }).set, { tabs: { padding: 0 } });
    assert.equal(Object.hasOwn(placed({ "t-home": { size: "small", label: "Home" } }), "set"), false);
    assert.equal(Object.hasOwn(placed({}), "set"), false);
    const at = "screens[0].bottom[0].props.set";
    const refusals = [
      [placing("t-dish"), "DESIGN_PROP_INVALID", `${at}: blocks of component tab-bar by id, each with the properties that differ here`],
      [placing({ "t-dish": "primary" }), "DESIGN_PROP_INVALID", `${at}.t-dish: the properties of a Button t-dish that differ here`],
      [placing({ "t-orders": { variant: "primary" } }), "DESIGN_PROP_INVALID", `${at}.t-orders: not a block of component tab-bar; its blocks are tabs, t-home, t-dish`],
      // A block's id and its blocks stay the component's.
      [placing({ "t-home": { id: "t-house" } }), "DESIGN_PROP_UNKNOWN", `${at}.t-home.id: a Button t-home takes label, variant, size, fullWidth, icon, goesTo, corners here`],
      [placing({ tabs: { content: [] } }), "DESIGN_PROP_UNKNOWN",
        `${at}.tabs.content: a Stack tabs takes direction, gap, padding, align, justify, background, rounded, border, wrap, scroll, gradient, image, tint, shadow, corners, minHeight, maxWidth, pattern here`],
      [placing({ "t-home": { variant: "loud" } }), "DESIGN_PROP_INVALID", `${at}.t-home.variant: primary, secondary, quiet, danger`],
      // The block as this place shows it passes the checks any block passes.
      [placing({ tabs: { direction: "column", scroll: true } }), "DESIGN_PROP_INVALID", `${at}.tabs.scroll: only a row scrolls sideways; set direction row`],
      [placing({ tabs: { wrap: true, scroll: true } }), "DESIGN_PROP_INVALID", `${at}.tabs.scroll: a row either wraps or scrolls; leave out wrap`],
      // A component that no longer has a block refuses the settings that name it, so a change to a component never drops them silently.
      [placing({ "t-dish": { variant: "primary" } }, [{ ...tabBar, content: [{ ...tabBar.content[0], props: { ...tabBar.content[0].props, content: [tabBar.content[0].props.content[0]] } }] }]),
        "DESIGN_PROP_INVALID", `${at}.t-dish: not a block of component tab-bar; its blocks are tabs, t-home`],
      [placing({ "t-dish": { variant: "primary" } }, [{ ...tabBar, content: [] }]), "DESIGN_PROP_INVALID", `${at}.t-dish: component tab-bar has no blocks to change`],
      [placing(Object.fromEntries(Array.from({ length: PROJECT_DESIGN_LIMITS.settings + 1 }, (_, index) => [`d${index}`, {}]))), "DESIGN_PROP_INVALID",
        `${at}: settings for at most 40 of the component's blocks`],
    ];
    for (const [document, code, detail] of refusals) rejects(() => parseProjectDesignDocument(document), code, detail);
    // A header's title and active item change where it is placed; the active item is still one of its items, its own or those set here.
    const header = { id: "header", title: "Header", content: [
      { type: "NavBar", props: { id: "nav", title: "Shop", items: ["Home", "Orders"], active: "Home" } },
      { type: "Image", props: { id: "logo", alt: "Logo" } },
    ] };
    const heading = (set) => ({ title: "Shop", components: [header], screens: [{ id: "orders", title: "Orders", top: [{ type: "Component", props: { id: "head", use: "header", set } }] }] });
    assert.deepEqual(parseProjectDesignDocument(heading({ nav: { title: "Your orders", active: "Orders" } })).screens[0].top[0].props.set, { nav: { title: "Your orders", active: "Orders" } });
    assert.deepEqual(parseProjectDesignDocument(heading({ nav: { items: ["Home", "Profile"], active: "Profile" } })).screens[0].top[0].props.set,
      { nav: { items: ["Home", "Profile"], active: "Profile" } });
    rejects(() => parseProjectDesignDocument(heading({ nav: { active: "Profile" } })), "DESIGN_PROP_INVALID", "screens[0].top[0].props.set.nav.active: one of its items");
    rejects(() => parseProjectDesignDocument(heading({ logo: { image: "https://example.com/logo.png" } })), "DESIGN_PROP_INVALID",
      "screens[0].top[0].props.set.logo.image: an image the project holds, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP");
    // A setting's link and picture count where the component is placed.
    const shown = parseProjectDesignDocument(heading({ nav: { links: [{ item: "Orders", goesTo: "orders" }, { item: "Home", goesTo: "home" }] }, logo: { image: designs.logoImage } }));
    assert.deepEqual(projectDesignBlockLinks(shown.screens[0].top[0]), [{ at: "set.nav.links[0].goesTo", goesTo: "orders" }, { at: "set.nav.links[1].goesTo", goesTo: "home" }]);
    assert.deepEqual(projectDesignLinkWarnings(shown), ["screens[0].top[0].props.set.nav.links[1].goesTo: this design has no screen home yet"]);
    assert.deepEqual(projectDesignScreenImages(shown, shown.screens[0]), [designs.logoImage]);
    assert.deepEqual(projectDesignImages(shown), [designs.logoImage]);
    assert.deepEqual(parseProjectDesignDocument(structuredClone(shown)), shown);
  });

  await assertContractCase("ADR-390/UI-175: overlays, maps, ratings, rows that scroll, typed values, more icons and forty screens keep canonical form", () => {
    const one = (block) => parseProjectDesignDocument(oneScreen([block])).screens[0].content[0].props;
    const refused = (block, code, detail) => rejects(() => parseProjectDesignDocument(oneScreen([block])), code, `screens[0].content[0].props.${detail}`);
    // A Modal over the screen, as a sheet along its bottom edge; the defaults, in place and in the middle, are left out.
    assert.deepEqual(one({ type: "Modal", props: { id: "m", title: "Size", overlay: true, placement: "bottom" } }), { id: "m", title: "Size", overlay: true, placement: "bottom", content: [] });
    assert.deepEqual(one({ type: "Modal", props: { id: "m", title: "Size", overlay: false, placement: "center" } }), { id: "m", title: "Size", content: [] });
    refused({ type: "Modal", props: { id: "m", title: "Size", placement: "top" } }, "DESIGN_PROP_INVALID", "placement: center, bottom");
    refused({ type: "Modal", props: { id: "m", title: "Size", overlay: "yes" } }, "DESIGN_PROP_INVALID", "overlay: true or false");
    // A map is drawn, never fetched: a place, a shape and a route.
    assert.deepEqual(one({ type: "Map", props: { id: "map", label: " 12 Baker Street ", ratio: "16:9", route: false } }), { id: "map", label: "12 Baker Street" });
    assert.deepEqual(one({ type: "Map", props: { id: "map", ratio: "9:16", route: true } }), { id: "map", ratio: "9:16", route: true });
    refused({ type: "Map", props: { id: "map", url: "https://tiles.example.com/{z}/{x}/{y}.png" } }, "DESIGN_PROP_UNKNOWN", "url: a Map takes label, ratio, route");
    // A rating is stars from 0 to 5 in halves, as text, because tool arguments take whole numbers only.
    for (const value of ["0", "0.5", "3", "4.5", "5", " 4.5 "]) assert.equal(one({ type: "Rating", props: { id: "r", value } }).value, value.trim());
    for (const value of ["5.5", "4.25", "4.0", "-1", "6", "", "four", 4, null]) {
      refused({ type: "Rating", props: { id: "r", value } }, "DESIGN_PROP_INVALID", 'value: stars from 0 to 5 in halves, as text such as "4.5"');
    }
    refused({ type: "Rating", props: { id: "r" } }, "DESIGN_PROP_INVALID", "value: required for a Rating");
    assert.deepEqual(one({ type: "Rating", props: { id: "r", value: "4.5", count: "1,284 reviews", size: "medium" } }), { id: "r", value: "4.5", count: "1,284 reviews" });
    // Only a row scrolls sideways, and a row either wraps or scrolls.
    assert.deepEqual(one({ type: "Stack", props: { id: "row", direction: "row", scroll: true } }), { id: "row", direction: "row", scroll: true, content: [] });
    assert.deepEqual(one({ type: "Stack", props: { id: "row", direction: "row", wrap: true, scroll: false } }), { id: "row", direction: "row", wrap: true, content: [] });
    refused({ type: "Stack", props: { id: "row", scroll: true } }, "DESIGN_PROP_INVALID", "scroll: only a row scrolls sideways; set direction row");
    refused({ type: "Stack", props: { id: "row", direction: "row", wrap: true, scroll: true } }, "DESIGN_PROP_INVALID", "scroll: a row either wraps or scrolls; leave out wrap");
    // A field shows what was typed in place of its placeholder.
    assert.deepEqual(one({ type: "Input", props: { id: "q", kind: "search", placeholder: "Search", value: " ramen " } }), { id: "q", placeholder: "Search", value: "ramen", kind: "search" });
    refused({ type: "Input", props: { id: "q", value: "x".repeat(121) } }, "DESIGN_PROP_INVALID", "value: text of 1 to 120 characters on one line");
    // Twenty-four more icons, for Icon blocks and Buttons.
    for (const name of ["camera", "credit-card", "thumbs-up", "navigation", "award"]) assert.equal(one({ type: "Icon", props: { id: "i", name } }).name, name);
    assert.equal(one({ type: "Button", props: { id: "b", label: "Send", icon: "send" } }).icon, "send");
    // A design holds up to forty screens.
    const screens = (count) => ({ title: "Many", screens: Array.from({ length: count }, (_, index) => ({ id: `s${index}`, title: `Screen ${index}`, content: [] })) });
    assert.equal(PROJECT_DESIGN_LIMITS.screens, 40);
    assert.equal(parseProjectDesignDocument(screens(40)).screens.length, 40);
    rejects(() => parseProjectDesignDocument(screens(41)), "DESIGN_SCREEN_LIMIT", "screens: at most 40; move some screens into another design");
    rejects(() => parseProjectDesignDocument(screens(0)), "DESIGN_SCREENS_INVALID", "screens: a list of 1 to 40 screens");
  });

  await assertContractCase("ADR-403/UI-175: the richer look keeps canonical form: fonts, a heading font and a scale, gradients, pictures behind blocks, shadows, corners, heights, widths, patterns, uneven grids, display headings and text variants", () => {
    const one = (block) => parseProjectDesignDocument(oneScreen([block])).screens[0].content[0].props;
    const refused = (block, detail) => rejects(() => parseProjectDesignDocument(oneScreen([block])), "DESIGN_PROP_INVALID", `screens[0].content[0].props.${detail}`);
    // The tokens name a heading font and a type scale; regular, the default scale, is left out, and an earlier design reads as before.
    const tokens = (value) => parseProjectDesignDocument({ ...oneScreen([]), tokens: value }).tokens;
    assert.deepEqual(tokens({ font: "inter", headingFont: "playfair-display", scale: "expressive" }),
      { ...PROJECT_DESIGN_DEFAULT_TOKENS, font: "inter", headingFont: "playfair-display", scale: "expressive" });
    assert.deepEqual(tokens({ font: "outfit", scale: "regular" }), { ...PROJECT_DESIGN_DEFAULT_TOKENS, font: "outfit" });
    assert.deepEqual(Object.keys(tokens({ font: "rounded" })), ["colors", "font", "radius", "spacing"]);
    for (const font of ["inter", "outfit", "space-grotesk", "playfair-display", "bebas-neue", "caveat"]) assert.equal(tokens({ font, headingFont: font }).headingFont, font);
    // ADR-479: the ten bundled families after caveat are fonts and heading fonts too.
    for (const font of ["instrument-serif", "instrument-sans", "newsreader", "bitter", "bricolage-grotesque", "manrope", "dm-sans", "sora", "ibm-plex-sans",
      "jetbrains-mono"]) assert.deepEqual(tokens({ font, headingFont: font }), { ...PROJECT_DESIGN_DEFAULT_TOKENS, font, headingFont: font });
    rejects(() => tokens({ headingFont: "comic-sans" }), "DESIGN_TOKENS_INVALID",
      "tokens.headingFont: sans, serif, mono, rounded, inter, outfit, space-grotesk, playfair-display, bebas-neue, caveat, instrument-serif, instrument-sans, "
      + "newsreader, bitter, bricolage-grotesque, manrope, dm-sans, sora, ibm-plex-sans, jetbrains-mono");
    rejects(() => tokens({ scale: "huge" }), "DESIGN_TOKENS_INVALID", "tokens.scale: compact, regular, expressive");
    // Every new property left at its default is left out.
    assert.deepEqual(one({ type: "Stack", props: { id: "s", gradient: "none", tint: "dark", shadow: "none", corners: "default", minHeight: "none", maxWidth: "none",
      pattern: "none" } }), { id: "s", content: [] });
    assert.deepEqual(one({ type: "Card", props: { id: "c", gradient: "none", tint: "dark", shadow: "none", corners: "default" } }), { id: "c", content: [] });
    assert.deepEqual(one({ type: "Grid", props: { id: "g", template: "equal", align: "stretch" } }), { id: "g", content: [] });
    assert.deepEqual(one({ type: "Heading", props: { id: "h", text: "Hi", size: "default", weight: "bold", uppercase: false, tracking: "normal" } }), { id: "h", text: "Hi" });
    assert.deepEqual(one({ type: "Text", props: { id: "t", text: "Hi", variant: "plain" } }), { id: "t", text: "Hi" });
    assert.deepEqual(one({ type: "Image", props: { id: "i", alt: "A", corners: "default", shadow: "none" } }), { id: "i", alt: "A" });
    assert.deepEqual(one({ type: "Button", props: { id: "b", label: "Go", corners: "default" } }), { id: "b", label: "Go" });
    // The rest are kept, in the catalog's order.
    assert.deepEqual(one({ type: "Stack", props: { id: "s", pattern: "grid", maxWidth: "narrow", minHeight: "screen", corners: "large", shadow: "lifted", tint: "primary",
      image: designs.heroImage, gradient: "accent", background: "primary" } }), { id: "s", background: "primary", gradient: "accent", image: designs.heroImage, tint: "primary",
      shadow: "lifted", corners: "large", minHeight: "screen", maxWidth: "narrow", pattern: "grid", content: [] });
    assert.deepEqual(one({ type: "Heading", props: { id: "h", text: "Hi", tracking: "wide", uppercase: true, weight: "black", size: "hero" } }),
      { id: "h", text: "Hi", size: "hero", weight: "black", uppercase: true, tracking: "wide" });
    assert.deepEqual(one({ type: "Grid", props: { id: "g", columns: 3, template: "1:2", align: "center" } }), { id: "g", columns: 3, template: "1:2", align: "center", content: [] });
    // A value outside a list is refused by name, and a picture behind blocks is named as an Image's, never a URL.
    refused({ type: "Stack", props: { id: "s", tint: "blue" } }, "tint: dark, none, light, primary");
    refused({ type: "Stack", props: { id: "s", minHeight: "huge" } }, "minHeight: none, short, medium, tall, screen");
    refused({ type: "Card", props: { id: "c", gradient: "rainbow" } }, "gradient: a token color, none, primary, background, surface, text, muted, accent, danger");
    refused({ type: "Card", props: { id: "c", image: "https://example.com/a.png" } },
      "image: an image the project holds, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP");
    refused({ type: "Grid", props: { id: "g", template: "1:4" } }, "template: equal, 1:2, 2:1, 1:3, 3:1, 1:1:2, 1:2:1, 2:1:1");
    refused({ type: "Heading", props: { id: "h", text: "Hi", size: "giant" } }, "size: default, large, display, hero");
    refused({ type: "Heading", props: { id: "h", text: "Hi", uppercase: "yes" } }, "uppercase: true or false");
    refused({ type: "Text", props: { id: "t", text: "Hi", variant: "shout" } }, "variant: plain, eyebrow, lead, quote, caption");
    refused({ type: "Image", props: { id: "i", alt: "A", corners: "pill" } }, "corners: default, square, large, circle, arch");
    refused({ type: "Button", props: { id: "b", label: "Go", corners: "large" } }, "corners: default, square, pill");
    // The landing page's pictures behind its hero and a plan card are the design's pictures, as its Image's is.
    const landing = parseProjectDesignDocument(designs.landing());
    assert.deepEqual(landing.tokens, { ...PROJECT_DESIGN_DEFAULT_TOKENS, colors: { ...PROJECT_DESIGN_DEFAULT_TOKENS.colors, primary: "#b45309", background: "#fffbf5",
      surface: "#ffffff", text: "#1c1917", muted: "#78716c", accent: "#f59e0b" }, font: "inter", headingFont: "playfair-display", scale: "expressive", radius: 14 });
    assert.equal(landing.screens[0].content[0].props.tint, undefined);
    assert.deepEqual(projectDesignImages(landing), [designs.heroImage, designs.photoImage]);
    assert.deepEqual(projectDesignScreenImages(landing, landing.screens[0]), [designs.heroImage, designs.photoImage]);
    assert.deepEqual(projectDesignScreenImages(landing, landing.screens[1]), []);
    // A placed component may show another picture behind its card.
    const placed = parseProjectDesignDocument({ title: "Placed", components: [{ id: "tile", title: "Tile", content: [{ type: "Card", props: { id: "tile-card" } }] }],
      screens: [{ id: "home", title: "Home", content: [{ type: "Component", props: { id: "t", use: "tile", set: { "tile-card": { image: designs.logoImage, tint: "light" } } } }] }] });
    assert.deepEqual(projectDesignScreenImages(placed, placed.screens[0]), [designs.logoImage]);
  });

  await assertContractCase("UI-175: a screen holds at most 200 blocks, nested at most eight deep", () => {
    const dividers = (count) => oneScreen(Array.from({ length: count }, (_, index) => ({ type: "Divider", props: { id: `d${index}` } })));
    assert.equal(parseProjectDesignDocument(dividers(PROJECT_DESIGN_LIMITS.blocks)).screens[0].content.length, 200);
    rejects(() => parseProjectDesignDocument(dividers(PROJECT_DESIGN_LIMITS.blocks + 1)), "DESIGN_BLOCK_LIMIT");
    // Nested blocks count toward the screen's total, and each screen has its own.
    const inside = oneScreen([{ type: "Stack", props: { id: "all", content: dividers(PROJECT_DESIGN_LIMITS.blocks).screens[0].content } }]);
    rejects(() => parseProjectDesignDocument(inside), "DESIGN_BLOCK_LIMIT");
    const two = { title: "Two", screens: [{ ...dividers(200).screens[0] }, { ...dividers(200).screens[0], id: "second" }] };
    assert.equal(parseProjectDesignDocument(two).screens[1].content.length, 200);
    assert.equal(projectDesignBlocks(parseProjectDesignDocument(nested(PROJECT_DESIGN_LIMITS.depth)).screens[0].content).at(-1).depth, 7);
    // An empty container may sit at the deepest level; a block below it may not.
    assert.doesNotThrow(() => parseProjectDesignDocument(nested(PROJECT_DESIGN_LIMITS.depth, false)));
    rejects(() => parseProjectDesignDocument(nested(PROJECT_DESIGN_LIMITS.depth + 1)), "DESIGN_DEPTH_LIMIT");
    // The whole design fits in 256 KiB, so every transport carries it.
    const paragraphs = (count) => oneScreen(Array.from({ length: count }, (_, index) => ({ type: "Text", props: { id: `t${index}`, text: "x".repeat(2000) } })));
    assert.equal(parseProjectDesignDocument(paragraphs(120)).screens[0].content.length, 120);
    rejects(() => parseProjectDesignDocument(paragraphs(140)), "DESIGN_TOO_LARGE", "design: at most 256 KiB; move some screens into another design");
  });

  await assertContractCase("UI-175: each save is a revision with its author, a removal keeps the record, and saving the name again starts anew", () => {
    const first = saveProjectDesign(undefined, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.gameScreens()), actor: agent,
      at: "2026-10-06T10:00:00.000Z" });
    assert.deepEqual([first.action, first.previousVersion, first.state.version, first.state.createdAt, first.state.savedBy], ["saved", 0, 1,
      "2026-10-06T10:00:00.000Z", agent]);
    // The human's save is the next revision, by the human.
    const second = saveProjectDesign(first.state, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.gameScreens({ title: "Emberfall, v2" })),
      actor: human, at: "2026-10-06T10:05:00.000Z" });
    assert.deepEqual([second.state.version, second.state.createdAt, second.state.document.title, second.state.savedBy], [2, "2026-10-06T10:00:00.000Z",
      "Emberfall, v2", human]);
    // ADR-389: a subagent's save names it as one.
    const subagent = { kind: "subagent", id: "designer.sub-1a2b" };
    assert.deepEqual(saveProjectDesign(second.state, { ...coordinates("emberfall"), document: second.state.document, actor: subagent,
      at: "2026-10-06T10:06:00.000Z" }).state.savedBy, subagent);
    const removed = removeProjectDesign(second.state, { actor: agent, at: "2026-10-06T10:10:00.000Z" });
    assert.deepEqual([removed.action, removed.state.version, removed.state.document, removed.state.savedBy], ["removed", 3, undefined, agent]);
    rejects(() => removeProjectDesign(removed.state, { actor: agent, at: "2026-10-06T10:11:00.000Z" }), "DESIGN_NOT_FOUND");
    rejects(() => removeProjectDesign(undefined, { actor: agent, at: "2026-10-06T10:11:00.000Z" }), "DESIGN_NOT_FOUND");
    const again = saveProjectDesign(removed.state, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.signIn()), actor: agent,
      at: "2026-10-06T10:20:00.000Z" });
    assert.deepEqual([again.state.version, again.state.createdAt], [4, "2026-10-06T10:20:00.000Z"]);
    // Replay rebuilds from the events, refusing a gap or a foreign event.
    const event = (transition) => ({ schema: PROJECT_DESIGN_EVENT_SCHEMA, payload: projectDesignPayload(transition) });
    assert.deepEqual(replayProjectDesign([event(first), event(second)]), second.state);
    assert.deepEqual(replayProjectDesign([event(first), event(second), event(removed), event(again)]), again.state);
    rejects(() => replayProjectDesign([event(first), event(removed)]), "DESIGN_EVENT_INVALID");
    rejects(() => replayProjectDesign([{ schema: "orchestra.other.v1", payload: {} }]), "DESIGN_EVENT_INVALID");
    rejects(() => replayProjectDesign([]), "DESIGN_NOT_FOUND");
    // The payload is plain JSON.
    assert.deepEqual(JSON.parse(JSON.stringify(projectDesignPayload(second))), projectDesignPayload(second));
  });

  await assertContractCase("UI-175: a project's current designs come from the newest event of each, newest first, without removed ones", () => {
    const committed = (transition, position) => ({ id: `event:${position}`, schema: PROJECT_DESIGN_EVENT_SCHEMA,
      aggregate: { type: "projectDesign", id: transition.state.aggregateId, sequence: transition.state.version },
      projectFeed: { projectId: transition.state.projectId, position: String(position) }, payload: projectDesignPayload(transition) });
    const save = (current, name, document, at, projectId = "project-1") => saveProjectDesign(current, { ...coordinates(name, projectId),
      document: parseProjectDesignDocument(document), actor: agent, at });
    const game = save(undefined, "emberfall", designs.gameScreens(), "2026-10-06T10:00:00.000Z");
    const signIn = save(undefined, "sign-in", designs.signIn(), "2026-10-06T10:01:00.000Z");
    const game2 = save(game.state, "emberfall", designs.gameScreens({ title: "Emberfall, v2" }), "2026-10-06T10:02:00.000Z");
    const gone = save(undefined, "scratch", designs.settings(), "2026-10-06T10:03:00.000Z");
    const removed = removeProjectDesign(gone.state, { actor: human, at: "2026-10-06T10:04:00.000Z" });
    const foreign = save(undefined, "other", designs.settings(), "2026-10-06T10:05:00.000Z", "project-2");
    const events = [game, signIn, game2, gone, removed, foreign].map((transition, index) => committed(transition, index + 1));
    assert.deepEqual(latestProjectDesigns(events, "project-1").map(({ name, version }) => [name, version]), [["emberfall", 2], ["sign-in", 1]]);
    assert.deepEqual(latestProjectDesigns(events, "project-2").map(({ name }) => name), ["other"]);
  });

  await assertContractCase("UI-175: the design in view names a design, its revision and a screen, and a block only when that screen holds it", () => {
    const focus = { name: "emberfall", revision: 2, screenId: "title", blockId: "play" };
    assert.deepEqual(parseProjectDesignFocus(focus), focus);
    assert.deepEqual(parseProjectDesignFocus({ name: "emberfall", revision: 1, screenId: "hud" }), { name: "emberfall", revision: 1, screenId: "hud" });
    for (const invalid of [null, [], "emberfall", { ...focus, extra: true }, { ...focus, name: "Emberfall" }, { ...focus, name: "" },
      { ...focus, revision: 0 }, { ...focus, revision: 1.5 }, { ...focus, revision: "2" }, { ...focus, screenId: "Title" },
      { ...focus, blockId: "1play" }, { ...focus, blockId: "p".repeat(81) }, { ...focus, blockId: null }, { name: "emberfall", revision: 2 }]) {
      rejects(() => parseProjectDesignFocus(invalid), "DESIGN_FOCUS_INVALID");
    }
    const document = parseProjectDesignDocument(designs.gameScreens());
    assert.equal(projectDesignHasFocus(document, focus), true);
    // A block nested in a Stack counts; a block of another screen, or a screen the design lacks, does not.
    assert.equal(projectDesignHasFocus(document, { ...focus, blockId: "game-name" }), true);
    assert.equal(projectDesignHasFocus(document, { ...focus, blockId: "score" }), false);
    assert.equal(projectDesignHasFocus(document, { name: "emberfall", revision: 2, screenId: "hud" }), true);
    assert.equal(projectDesignHasFocus(document, { name: "emberfall", revision: 2, screenId: "credits" }), false);
  });

  await assertContractCase("ADR-498/UI-175: a pointed element names its path, tag, words and label in one shape; a design focus holds it only on an HTML screen", () => {
    const element = { path: "main > section:nth-of-type(2) > button", tag: "button", text: "Sign up", label: "Create an account" };
    const focus = { name: "bakery", revision: 1, screenId: "home", element };
    assert.deepEqual(parseProjectDesignFocus(focus), focus);
    assert.deepEqual(parseProjectPointedElement({ path: "img", tag: "img" }), { path: "img", tag: "img" });
    for (const invalid of [{ ...element, path: "main > a" }, { ...element, path: "main >button" }, { ...element, path: "Main > button" },
      { ...element, path: "main > button:nth-of-type(0)" }, { ...element, path: `${"div > ".repeat(80)}button` }, { ...element, tag: "BUTTON" },
      { ...element, text: "" }, { ...element, text: " Sign up" }, { ...element, text: "Sign\nup" }, { ...element, text: "s".repeat(121) },
      { ...element, label: "a\u2028b" }, { ...element, extra: 1 }, { path: "button" }, null, "button"]) {
      assert.throws(() => parseProjectPointedElement(invalid), (error) => error instanceof PointedElementError && error.code === "POINTED_ELEMENT_INVALID",
        JSON.stringify(invalid)?.slice(0, 60));
      rejects(() => parseProjectDesignFocus({ ...focus, element: invalid }), "DESIGN_FOCUS_INVALID");
    }
    // A block or an element, never both; an element only on an HTML design's screen.
    rejects(() => parseProjectDesignFocus({ ...focus, blockId: "play" }), "DESIGN_FOCUS_INVALID");
    assert.equal(projectDesignHasFocus(parseProjectDesignDocument(designs.htmlBakery()), focus), true);
    assert.equal(projectDesignHasFocus(parseProjectDesignDocument(designs.htmlBakery()), { ...focus, screenId: "menu" }), false);
    assert.equal(projectDesignHasFocus(parseProjectDesignDocument(designs.gameScreens()), { name: "emberfall", revision: 2, screenId: "title", element }), false);
    // The running app's page is a path inside the Preview: no scheme, host, query, fragment or step up a folder.
    const preview = { path: "/settings/profile", element };
    assert.deepEqual(parseProjectPreviewFocus(preview), preview);
    for (const path of ["settings", "//evil.example/x", "/a?b=1", "/a#top", "/a/../b", "/..", `/${"a".repeat(200)}`, "/a b", "http://127.0.0.1/"]) {
      assert.throws(() => parseProjectPreviewFocus({ ...preview, path }), (error) => error instanceof PointedElementError && error.code === "PREVIEW_FOCUS_INVALID", path);
    }
    assert.throws(() => parseProjectPreviewFocus({ ...preview, extra: true }), PointedElementError);
    assert.throws(() => parseProjectPreviewFocus({ path: "/" }), PointedElementError);
    assert.equal(pointedElementNote(element), "the button element “Sign up” at `main > section:nth-of-type(2) > button`");
    assert.equal(pointedElementNote({ path: "main > img", tag: "img", label: "A loaf" }), "the img element “A loaf” at `main > img`");
  });
}
