/**
 * Checks that the project design schemas, the domain catalog and the production design parser and transitions agree (ADR-360; ADR-389 stage B:
 * pictures and components; ADR-390: bars, settings, overlays, maps, ratings and forty screens; ADR-403: the richer look).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import Ajv from "ajv";
import { parseProjectDesignView } from "@orchestra/schemas/wire/design";
import { hasProjectDesignDocument, projectDesignSummary, projectDesignView } from "../../service/dist/application/project-design-view.js";
import { projectPlanBrowserChecks, projectPlanReviewDesignDocuments, projectPlanReviewDesigns } from "../../service/dist/application/work-plan-projection.js";
import {
  PROJECT_DESIGN_CATALOG,
  PROJECT_DESIGN_LIMITS,
  parseProjectDesignDocument,
  parseProjectDesignFocus,
  parseProjectDesignImage,
  projectDesignAggregateId,
  projectDesignPayload,
  removeProjectDesign,
  saveProjectDesign,
} from "../../service/dist/domain/project-design.js";
import { FakeProjectDesignFactory } from "../../testkit/src/index.mjs";
import { assertContractCase } from "../../testkit/scenarios/contract-case.mjs";

/** Validates committed design payloads and canonical documents at both boundaries. */
export async function verifyContract() {
  const schema = JSON.parse(readFileSync(new URL("../project-design/project-design.v1.schema.json", import.meta.url), "utf8"));
  const wireSchema = JSON.parse(readFileSync(new URL("../wire/project-design.v1.schema.json", import.meta.url), "utf8"));
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
  const validatePayload = ajv.compile(schema);
  const validateDocument = ajv.getSchema(`${schema.$id}#/$defs/Document`);
  const designs = new FakeProjectDesignFactory();
  const fixtures = [["emberfall", designs.gameScreens()], ["sign-in", designs.signIn()], ["settings", designs.settings()], ["dashboard", designs.dashboard()],
    ["checkout", designs.checkout()], ["storefront", designs.storefront()], ["courier", designs.phoneApp()], ["landing", designs.landing()]];
  const coordinates = (name) => ({ aggregateId: projectDesignAggregateId("project-1", name), tenantId: "tenant-1", projectId: "project-1", name });
  const agent = { kind: "agent", id: "agent:lead" };
  const human = { kind: "human", id: "human:owner" };
  const subagent = { kind: "subagent", id: "designer.sub-1a2b" };

  await assertContractCase("UI-175/NFR-COMP-001: every committed design payload matches the project-design v1 schema", () => {
    for (const [name, document] of fixtures) {
      const canonical = parseProjectDesignDocument(document);
      assert.equal(validateDocument(canonical), true, JSON.stringify(validateDocument.errors));
      const saved = saveProjectDesign(undefined, { ...coordinates(name), document: canonical, actor: agent, at: "2026-10-06T10:00:00.000Z" });
      assert.equal(validatePayload(projectDesignPayload(saved)), true, JSON.stringify(validatePayload.errors));
      const removed = removeProjectDesign(saved.state, { actor: human, at: "2026-10-06T10:01:00.000Z" });
      assert.equal(validatePayload(projectDesignPayload(removed)), true, JSON.stringify(validatePayload.errors));
    }
  });

  await assertContractCase("UI-175/NFR-COMP-001: both schemas define exactly the domain catalog's blocks and properties", () => {
    const types = Object.keys(PROJECT_DESIGN_CATALOG);
    assert.deepEqual(schema.$defs.Block.oneOf.map(({ $ref }) => $ref), types.map((type) => `#/$defs/${type}Block`));
    assert.deepEqual(wireSchema.definitions.ProjectDesignBlock.oneOf.map(({ $ref }) => $ref), types.map((type) => `#/definitions/ProjectDesign${type}Block`));
    for (const [type, entry] of Object.entries(PROJECT_DESIGN_CATALOG)) {
      const properties = ["id", ...Object.keys(entry.props), ...(entry.container ? ["content"] : [])];
      assert.deepEqual(Object.keys(schema.$defs[`${type}Block`].properties.props.properties), properties, type);
      assert.deepEqual(Object.keys(wireSchema.definitions[`ProjectDesign${type}Block`].properties.props.properties), properties, type);
      assert.deepEqual(wireSchema.definitions[`ProjectDesign${type}Block`].properties.props.required, schema.$defs[`${type}Block`].properties.props.required, type);
    }
  });

  await assertContractCase("ADR-389 stage B/ADR-403/NFR-COMP-001/NFR-SEC-001: both schemas admit exactly the picture references the parser does, in an Image and behind a Stack or Card", () => {
    const patterns = [schema.$defs.ImageBlock.properties.props.properties.image, wireSchema.definitions.ProjectDesignImageBlock.properties.props.properties.image,
      schema.$defs.Picture, wireSchema.definitions.ProjectDesignPicture];
    for (const block of ["Stack", "Card"]) {
      assert.deepEqual(schema.$defs[`${block}Block`].properties.props.properties.image, { $ref: "#/$defs/Picture" });
      assert.deepEqual(wireSchema.definitions[`ProjectDesign${block}Block`].properties.props.properties.image, { $ref: "#/definitions/ProjectDesignPicture" });
    }
    const sha = "0123456789abcdef".repeat(4);
    for (const value of [`input:${sha}`, "deliverable:task-1/brand/logo.png", "deliverable:work-item:1a2b/shots/Home Page.JPG", "deliverable:t/a.jpeg",
      "deliverable:t/.well-known/a b.GIF", "deliverable:t/..png", "deliverable:t/.../a.png", "deliverable:t/a .png",
      "https://example.com/a.png", "data:image/png;base64,AAAA", `input:${sha.toUpperCase()}`, "deliverable:task-1/../secret.png", "deliverable:task-1/./a.png",
      "deliverable:task-1/brand/.png", "deliverable:task-1/brand /a.png", "deliverable:task-1/ a.png", "deliverable:task-1/\u00a0a.png", "deliverable:task-1/a.svg",
      "deliverable:task-1//a.png", "deliverable:task-1/a\\b.png", "deliverable:task-1/a\u0000.png", "deliverable:/a.png", `deliverable:t/${"a".repeat(400)}.png`]) {
      let parsed = true;
      try { parseProjectDesignImage(value); } catch { parsed = false; }
      for (const { pattern, maxLength } of patterns) assert.equal(value.length <= maxLength && new RegExp(pattern, "u").test(value), parsed, value);
    }
  });

  await assertContractCase("UI-175/NFR-COMP-001: Design mode's design view and the cockpit's design list match their wire contracts", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validateHierarchy = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkHierarchyProjection" });
    const saved = fixtures.map(([name, document], index) => saveProjectDesign(undefined, { ...coordinates(name), document: parseProjectDesignDocument(document),
      actor: index === 0 ? agent : index === 3 ? subagent : human, at: `2026-10-06T10:0${index}:00.000Z` }).state);
    for (const state of saved) {
      assert.equal(hasProjectDesignDocument(state), true);
      const view = projectDesignView(state);
      assert.deepEqual(parseProjectDesignView(JSON.parse(JSON.stringify(view))), view);
    }
    const hierarchy = { asOfPosition: "9", truncated: false, items: [], designs: saved.map(projectDesignSummary) };
    assert.equal(validateHierarchy(hierarchy), true, JSON.stringify(validateHierarchy.errors));
    assert.deepEqual(hierarchy.designs.map(({ name, screens, revision, savedBy, savedByAgent }) => [name, screens, revision, savedBy, savedByAgent]),
      [["emberfall", 2, 1, "agent", undefined], ["sign-in", 1, 1, "human", undefined], ["settings", 1, 1, "human", undefined],
        ["dashboard", 2, 1, "subagent", "designer.sub-1a2b"], ["checkout", 3, 1, "human", undefined], ["storefront", 3, 1, "human", undefined],
        ["courier", 2, 1, "human", undefined], ["landing", 2, 1, "human", undefined]]);
    // ADR-403: the view carries the heading font and the type scale, and the look's choices on the blocks.
    const landing = projectDesignView(saved[7]);
    assert.deepEqual([landing.tokens.font, landing.tokens.headingFont, landing.tokens.scale], ["inter", "playfair-display", "expressive"]);
    assert.deepEqual([landing.screens[0].content[0].props.image, landing.screens[0].content[0].props.minHeight, landing.screens[0].content[2].props.pattern],
      [designs.heroImage, "tall", "dots"]);
    assert.equal(Object.hasOwn(projectDesignView(saved[0]).tokens, "headingFont"), false);
    // ADR-390: the view carries a screen's bars and a placed component's settings.
    assert.deepEqual([projectDesignView(saved[6]).screens[0].top.map(({ props }) => props.id), projectDesignView(saved[6]).screens[1].bottom[0].props.set],
      [["app-bar"], { "t-home": { variant: "quiet" }, "t-dish": { variant: "primary" } }]);
    // ADR-389 stage B: the view carries a design's components, and a design without them has none.
    assert.deepEqual([projectDesignView(saved[5]).components.map(({ id }) => id), Object.hasOwn(projectDesignView(saved[0]), "components")],
      [["header", "product-card"], false]);
    // ADR-389: the view says a design is drawn as a wireframe, and which subagent saved it.
    assert.deepEqual([projectDesignView(saved[3]).wireframe, projectDesignView(saved[3]).savedByAgent, Object.hasOwn(projectDesignView(saved[0]), "wireframe")],
      [true, "designer.sub-1a2b", false]);
    assert.equal(validateHierarchy({ ...hierarchy, designs: [{ ...hierarchy.designs[3], savedBy: "robot" }] }), false);
    assert.equal(validateHierarchy({ ...hierarchy, designs: [{ ...hierarchy.designs[0], screens: 0 }] }), false);
    // ADR-390: a design of forty screens lists in the cockpit; forty-one is more than a design holds.
    assert.equal(validateHierarchy({ ...hierarchy, designs: [{ ...hierarchy.designs[0], screens: PROJECT_DESIGN_LIMITS.screens }] }), true);
    assert.equal(validateHierarchy({ ...hierarchy, designs: [{ ...hierarchy.designs[0], screens: PROJECT_DESIGN_LIMITS.screens + 1 }] }), false);
    assert.equal(validateHierarchy({ ...hierarchy, designs: [{ ...hierarchy.designs[0], document: {} }] }), false);
    // The human's read names the design's saved revisions, newest first, to open an earlier one.
    const history = [{ revision: 3, title: "Emberfall, v3", savedAt: "2026-10-06T10:07:00.000Z", savedBy: "subagent" },
      { revision: 2, title: "Emberfall, v2", savedAt: "2026-10-06T10:05:00.000Z", savedBy: "human" },
      { revision: 1, title: "Emberfall screens", savedAt: "2026-10-06T10:00:00.000Z", savedBy: "agent" }];
    assert.deepEqual(parseProjectDesignView({ ...projectDesignView(saved[0]), history }).history, history);
    for (const invalid of [[{ ...history[0], revision: 0 }], [{ ...history[0], savedBy: "system" }], [{ ...history[0], path: "Designs/x" }],
      Array.from({ length: 51 }, (_, index) => ({ ...history[1], revision: index + 1 }))]) {
      assert.throws(() => parseProjectDesignView({ ...projectDesignView(saved[0]), history: invalid }), /PROJECT_DESIGN_INVALID/u);
    }
    // Design mode admits only the closed view: an unknown field, block or property, a raw color, or a URL is refused before anything is drawn.
    const view = projectDesignView(saved[0]);
    const screen = view.screens[0];
    for (const invalid of [{ ...view, layout: "free" }, { ...view, revision: 0 }, { ...view, savedBy: "system" },
      { ...view, tokens: { ...view.tokens, colors: { ...view.tokens.colors, primary: "orange" } } },
      { ...view, screens: [{ ...screen, content: [{ type: "Video", props: { id: "v" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Image", props: { id: "i", alt: "Hero", src: "https://example.com/a.png" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Heading", props: { id: "h", text: "Hi", color: "#ff0000" } }] }] },
      { ...view, screens: [{ ...screen, device: "watch" }] },
      { ...view, wireframe: "yes" }, { ...view, savedByAgent: "" },
      { ...view, screens: [{ ...screen, content: [{ type: "Icon", props: { id: "i", name: "rocket" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Button", props: { id: "b", label: "Go", goesTo: "https://example.com" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Tabs", props: { id: "t", items: ["A", "B"], links: [{ item: "A", goesTo: "home", href: "/" }] } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Table", props: { id: "t", columns: ["A"], rows: [["x\ny"]] } }] }] },
      // ADR-389 stage B: a picture is a reference the project holds, never a URL; components are closed and bounded.
      { ...view, screens: [{ ...screen, content: [{ type: "Image", props: { id: "i", alt: "Hero", image: "https://example.com/a.png" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Image", props: { id: "i", alt: "Hero", image: "deliverable:task-1/../secret.png" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Component", props: { id: "c" } }] }] },
      { ...view, components: [] }, { ...view, components: [{ id: "Header", title: "Header", content: [] }] },
      { ...view, components: [{ id: "header", title: "Header", content: [], device: "phone" }] },
      { ...view, components: Array.from({ length: 21 }, (_, index) => ({ id: `c${index}`, title: "Part", content: [] })) },
      // ADR-390: bars hold blocks, a rating is text in halves, a map fetches nothing, and settings name blocks.
      { ...view, screens: [{ ...screen, top: "app bar" }] }, { ...view, screens: [{ ...screen, bottom: [{ type: "Video", props: { id: "v" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Rating", props: { id: "r", value: 4 } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Rating", props: { id: "r", value: "4.25" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Map", props: { id: "m", tiles: "https://example.com/{z}/{x}/{y}.png" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Modal", props: { id: "m", title: "Size", placement: "top" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Component", props: { id: "c", use: "header", set: { "1st": { label: "Go" } } } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Component", props: { id: "c", use: "header", set: { nav: "Orders" } } }] }] },
      { ...view, screens: Array.from({ length: PROJECT_DESIGN_LIMITS.screens + 1 }, (_, index) => ({ ...screen, id: `s${index}` })) },
      // ADR-403: the look's choices are named, never values: no font, scale, tint or size outside its list, and no URL behind blocks.
      { ...view, tokens: { ...view.tokens, headingFont: "Comic Sans MS" } }, { ...view, tokens: { ...view.tokens, scale: 1.2 } },
      { ...view, tokens: { ...view.tokens, font: "https://fonts.example.com/a.woff2" } },
      { ...view, screens: [{ ...screen, content: [{ type: "Stack", props: { id: "s", image: "https://example.com/a.png", content: [] } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Card", props: { id: "c", gradient: "linear-gradient(red, blue)", content: [] } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Stack", props: { id: "s", tint: "rgba(0,0,0,.5)", content: [] } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Heading", props: { id: "h", text: "Hi", size: "72px" } }] }] },
      { ...view, screens: [{ ...screen, content: [{ type: "Grid", props: { id: "g", template: "1fr 2fr", content: [] } }] }] }]) {
      assert.throws(() => parseProjectDesignView(invalid), /PROJECT_DESIGN_INVALID/u);
    }
  });

  await assertContractCase("ADR-360/UI-175/NFR-COMP-001: a chat message's design in view matches the cockpit wire, which admits what the service does", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const compile = (name) => new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: `#/definitions/${name}` });
    const validateEntry = compile("MessageEntry"), validateFocus = compile("MessageDesignFocus");
    const entry = { kind: "message", eventId: "event-1", messageId: "message-1", channelId: "main", committedAt: "2026-10-06T10:00:00.000Z",
      reconcilesProvisionalIds: [], author: { kind: "human", displayName: "Owner" }, body: "Make the play button bigger",
      design: { name: "emberfall", revision: 2, screenId: "title", blockId: "play" } };
    assert.equal(validateEntry(entry), true, JSON.stringify(validateEntry.errors));
    const focus = entry.design;
    for (const valid of [focus, { name: "emberfall", revision: 1, screenId: "hud" }, { ...focus, blockId: `b${"x".repeat(79)}` }]) {
      assert.equal(validateFocus(valid), true, JSON.stringify(valid));
      assert.deepEqual(parseProjectDesignFocus(valid), valid);
    }
    for (const invalid of [{ ...focus, revision: 0 }, { ...focus, revision: 1.5 }, { ...focus, name: "Emberfall" }, { ...focus, screenId: "-title" },
      { ...focus, blockId: "1play" }, { ...focus, blockId: `b${"x".repeat(80)}` }, { ...focus, extra: true }, { name: "emberfall", revision: 2 }]) {
      assert.equal(validateFocus(invalid), false, JSON.stringify(invalid));
      assert.throws(() => parseProjectDesignFocus(invalid), (error) => error.code === "DESIGN_FOCUS_INVALID");
    }
  });

  await assertContractCase("ADR-360 step 4/UI-175/NFR-COMP-001: a phase review's designs match the cockpit wire, which admits what the service projects", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validate = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkPlanReview" });
    const first = saveProjectDesign(undefined, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.gameScreens()), actor: agent,
      at: "2026-10-06T09:00:00.000Z" }).state;
    const second = saveProjectDesign(first, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.gameScreens({ title: "Emberfall, v2" })),
      actor: human, at: "2026-10-06T11:00:00.000Z" }).state;
    const plan = { stages: [{ id: "phase-1", goal: "Build the title screen of Designs/emberfall", doneWhen: [], tasks: [] }] };
    const shown = projectPlanReviewDesigns(plan, [], "phase-1", "2026-10-06T10:00:00.000Z", [first, second]);
    assert.deepEqual(shown, [{ name: "emberfall", title: "Emberfall screens", revision: 1, screens: [{ id: "title", title: "Title screen" }], latestRevision: 2 }]);
    const review = { stageId: "phase-1", approvalId: "approval-1", summary: "Done.", submittedAt: "2026-10-06T10:00:00.000Z", artifacts: [], criteria: [], designs: shown };
    const { latestRevision: _newer, ...current } = shown[0];
    for (const valid of [review, { ...review, designs: [current] }, { ...review, designs: [{ ...current, removed: true }] },
      { ...review, designs: Array.from({ length: 4 }, () => current) }]) assert.equal(validate(valid), true, JSON.stringify(validate.errors));
    for (const invalid of [{ ...review, designs: [] }, { ...review, designs: Array.from({ length: 5 }, () => current) },
      { ...review, designs: [{ ...current, revision: 0 }] }, { ...review, designs: [{ ...current, name: "Emberfall" }] },
      { ...review, designs: [{ ...current, screens: [] }] }, { ...review, designs: [{ ...current, screens: Array.from({ length: PROJECT_DESIGN_LIMITS.screens + 1 }, () => current.screens[0]) }] },
      { ...review, designs: [{ ...current, screens: [{ id: "title" }] }] },
      { ...review, designs: [{ ...current, removed: false }] }, { ...review, designs: [{ ...current, latestRevision: 1 }] },
      { ...review, designs: [{ ...current, design: {} }] }]) assert.equal(validate(invalid), false, JSON.stringify(invalid.designs).slice(0, 160));
  });

  await assertContractCase("ADR-360 step 5/UI-175/NFR-COMP-001: a browser check's design matches the cockpit wire, which admits what the service projects", () => {
    const wire = JSON.parse(readFileSync(new URL("../wire/cockpit.v1.schema.json", import.meta.url), "utf8"));
    const validate = new Ajv({ strict: false, allowUnionTypes: true }).compile({ definitions: wire.definitions, $ref: "#/definitions/WorkPlanBrowserCheck" });
    const state = saveProjectDesign(undefined, { ...coordinates("emberfall"), document: parseProjectDesignDocument(designs.gameScreens()), actor: agent,
      at: "2026-10-06T09:00:00.000Z" }).state;
    const report = { source: "taskOwner", taskId: "task-1", attemptId: "attempt", inputDigest: `sha256:${"a".repeat(64)}`, workspaceDigest: `sha256:${"b".repeat(64)}`,
      files: [], checks: [{ name: "Title screen of Designs/emberfall", outcome: "passed", details: "Clicked Play.", files: [], required: false, kind: "browser",
        referenceId: "owner-check:1" }] };
    const items = [{ id: "task-1", key: "task-1", title: "Build the title screen", description: "", request: { stageId: "phase-1", filedAt: "2026-10-06T09:30:00.000Z" },
      executionContract: { acceptanceCriteria: [], evidenceRequirements: [], stopCondition: "" }, submissions: [{ workReport: report }] }];
    const plan = { stages: [{ id: "phase-1", goal: "Play", doneWhen: [], tasks: [] }] };
    const [check] = projectPlanBrowserChecks(items, "phase-1", projectPlanReviewDesignDocuments(plan, items, "phase-1", "2026-10-06T10:00:00.000Z", [state]));
    assert.deepEqual(check.design, { name: "emberfall", title: "Emberfall screens", revision: 1, screen: { id: "title", title: "Title screen" } });
    const { screen, ...whole } = check.design;
    for (const valid of [check, { ...check, design: whole }]) assert.equal(validate(valid), true, JSON.stringify(validate.errors));
    for (const invalid of [{ ...whole, name: "Emberfall" }, { ...whole, title: "" }, { ...whole, title: "x".repeat(81) }, { ...whole, revision: 0 },
      { ...whole, revision: 1.5 }, { ...whole, extra: true }, { title: whole.title, revision: 1 }, { ...whole, screen: { id: "title" } },
      { ...whole, screen: { ...screen, id: "-title" } }, { ...whole, screen: { ...screen, blockId: "play" } }]) {
      assert.equal(validate({ ...check, design: invalid }), false, JSON.stringify(invalid));
    }
  });

  await assertContractCase("UI-175/NFR-COMP-001: the stored schema is closed where the parser is", () => {
    const canonical = parseProjectDesignDocument(designs.signIn());
    const screen = canonical.screens[0];
    for (const document of [
      { ...canonical, layout: "free" },
      { ...canonical, title: "x".repeat(81) },
      { ...canonical, screens: [] },
      { ...canonical, tokens: { ...canonical.tokens, colors: { ...canonical.tokens.colors, primary: "#FFF" } } },
      { ...canonical, screens: [{ ...screen, id: "Home" }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Heading", props: { id: "h", text: "Hi", html: "<b>Hi</b>" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Button", props: { id: "b", label: "Go", content: [] } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Select", props: { id: "s", label: "Pick" } }] }] },
      // ADR-389 stage B: pictures and components, refused by both.
      { ...canonical, screens: [{ ...screen, content: [{ type: "Image", props: { id: "i", alt: "A", image: "data:image/png;base64,AAAA" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Image", props: { id: "i", alt: "A", image: "deliverable:task-1/a.svg" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Component", props: { id: "c" } }] }] },
      { ...canonical, components: [{ id: "Header", title: "Header", content: [] }] },
      { ...canonical, components: [{ id: "header", title: "Header", content: [], style: "x" }] },
      // ADR-390: bars, ratings, maps, overlays, rows that scroll and settings, refused by both.
      { ...canonical, screens: [{ ...screen, top: "app bar" }] },
      { ...canonical, screens: [{ ...screen, bottom: [{ type: "Heading", props: { id: "h" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Rating", props: { id: "r", value: "5.5" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Rating", props: { id: "r" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Map", props: { id: "m", url: "https://example.com" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Modal", props: { id: "m", title: "Size", placement: "side" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Stack", props: { id: "s", scroll: "yes" } }] }] },
      { ...canonical, screens: [{ ...screen, content: [{ type: "Component", props: { id: "c", use: "header", set: { "1st": { label: "Go" } } } }] }] },
      { ...canonical, screens: Array.from({ length: PROJECT_DESIGN_LIMITS.screens + 1 }, (_, index) => ({ ...screen, id: `s${index}` })) },
    ]) {
      assert.equal(validateDocument(document), false, JSON.stringify(document).slice(0, 120));
      assert.throws(() => parseProjectDesignDocument(document));
    }
  });

  await assertContractCase("ADR-404/UI-175/NFR-COMP-001: an HTML design's canonical form, payloads and view match both schemas, which bound its markup and stylesheet", () => {
    const canonical = parseProjectDesignDocument(designs.htmlBakery());
    assert.equal(validateDocument(canonical), true, JSON.stringify(validateDocument.errors));
    const saved = saveProjectDesign(undefined, { ...coordinates("bakery"), document: canonical, actor: agent, at: "2026-10-13T10:00:00.000Z" });
    assert.equal(validatePayload(projectDesignPayload(saved)), true, JSON.stringify(validatePayload.errors));
    const view = projectDesignView(saved.state);
    assert.deepEqual([view.format, view.css, view.screens.map(({ html }) => typeof html)], ["html", canonical.css, ["string", "string"]]);
    assert.deepEqual(parseProjectDesignView(JSON.parse(JSON.stringify(view))), view);
    assert.deepEqual(projectDesignSummary(saved.state).screens, 2);
    const screen = canonical.screens[0];
    // Both boundaries refuse another format, a stylesheet or markup that is not text or over its bound, and an empty stylesheet kept as one.
    for (const document of [{ ...canonical, format: "blocks" }, { ...canonical, format: "markdown" }, { ...canonical, css: 7 }, { ...canonical, css: "" },
      { ...canonical, css: "x".repeat(131_073) }, { ...canonical, screens: [{ ...screen, html: 7 }] }, { ...canonical, screens: [{ ...screen, html: "x".repeat(98_305) }] }]) {
      assert.equal(validateDocument(document), false, JSON.stringify(document).slice(0, 120));
    }
    for (const invalid of [{ ...view, format: "markdown" }, { ...view, css: "" }, { ...view, screens: [{ ...view.screens[0], html: 7 }] }]) {
      assert.throws(() => parseProjectDesignView(invalid), /PROJECT_DESIGN_INVALID/u);
    }
  });
}
