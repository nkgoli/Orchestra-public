// Verifies the Agent's design tools (ADR-360): designing screens, reading them back with an outline, changing a design at its current revision after the human's edit, typed rejections with repair hints, removal and the overview.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { v5 as uuid } from "uuid";
import { FakeEventStore, FakeProjectDesignFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ManagerHierarchyCommandJournalService, ManagerJiraCommandService, ProjectDesignService, WorkItemService,
  EventStoreWorkItemRelationshipAuthorizer, citedDesignNames, projectDesignFocusForAgent, projectDesignFocusNote, projectDesignOutline, projectDesignTokenFile,
  projectDesignView, taskDesignOutlines } from "../../../dist/application/index.js";
import { ManagerMcpService } from "../../../dist/application/manager-mcp-service.js";
import { ManagerMcpController } from "../../../dist/application/manager-mcp-controller.js";
import { DEFAULT_ADJUSTABLE_LIMITS, PROJECT_DESIGN_CATALOG, PROJECT_DESIGN_FONTS, PROJECT_DESIGN_SCALES, PROJECT_DESIGN_TEMPLATES, PROJECT_DESIGN_THEMES,
  PROJECT_DESIGN_THEME_COLORS, PROJECT_DESIGN_THEME_FITS, PROJECT_DESIGN_THEME_MOODS, latestProjectDesigns, limitAmount, parseProjectDesignDocument,
  projectDesignTemplateDocument, projectDesignTheme } from "../../../dist/domain/index.js";
import { MANAGER_DESIGN_GUIDANCE, MANAGER_HUMAN_SESSION_OVERVIEW_NOTE, managerContextOverview } from "../../../dist/application/manager-context-view.js";
import { registerManagerCommandTools } from "../../../../integrations/acp/managed-runtime/manager-commands.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const workAuthority = { tenantId: "tenant-1", projectId: "project-1", workspaceId: "workspace-1", aclSnapshotId: "acl-1",
  retentionPolicyId: "retention-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation-1", classification: ["internal"],
  permissions: ["workItem:write", "workItem:assign", "workItem:projectLeadClose"] };
const authority = { tenantId: "tenant-1", projectId: "project-1", subjectId: "manager-context:1", actorId: "lead",
  attemptId: "attempt-1", correlationId: "correlation-1", classification: ["internal"], validate: async () => {} };
const turn = { sourceMessageId: "message-1", attemptId: "attempt-1", contextReceiptId: "receipt-1", contextReceiptHash: "a".repeat(64), inputAttachments: [] };
const humanAuthority = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "human", id: "human:owner" }, correlationId: "design:human",
  classification: ["internal"] };

/** The Agent's tools over one event store; designs are listed from the project feed as the sidecar lists them from its snapshot. */
function fixture() {
  const events = new FakeEventStore();
  let sequence = 0;
  let tick = 0;
  const clock = { now: () => new Date(Date.parse("2026-10-06T12:00:00.000Z") + (tick++) * 1000).toISOString() };
  const eventIds = { nextId: () => `design-event-${++sequence}` };
  const workItems = new WorkItemService({ events, clock, eventIds, relationshipAuthorizer: new EventStoreWorkItemRelationshipAuthorizer(events) });
  const journal = new ManagerHierarchyCommandJournalService({ events, clock, eventIds, digest });
  const jira = new ManagerJiraCommandService({ workItems, hierarchyJournal: journal,
    executor: { assign: async () => { throw new Error("Tests record dispatch without launching a provider"); } }, now: clock.now, digest, uuid: value => uuid(value, uuid.URL) });
  const designs = new ProjectDesignService({ events, clock, eventIds, digest,
    list: async (tenantId, projectId) => latestProjectDesigns((await events.readProjectFeed({ tenantId, projectId, limit: 10_000 })).events, projectId) });
  const project = { id: "project-1", name: "Emberfall", revision: 1, team: { manager: { id: "lead", name: "Lead", role: "Manager" }, consultants: [] } };
  // The Agent's context carries the project's designs as the sidecar reads them from its snapshot.
  const context = async () => {
    const projectDesigns = latestProjectDesigns((await events.readProjectFeed({ tenantId: "tenant-1", projectId: "project-1", limit: 10_000 })).events, "project-1");
    return { jira: { asOfPosition: "0", truncated: false, items: [] }, materialUpdates: [], outputFiles: [], ...(projectDesigns.length === 0 ? {} : { projectDesigns }) };
  };
  const controller = new ManagerMcpController({ digest, project: async () => project, workItems, jira, designs, overviewContext: context, taskList: async () => (await context()).jira, delegationContext: context,
    authority: () => workAuthority, receipts: async () => [], activate: () => {}, prepareRetry: async () => {}, respond: async () => "reply",
    actions: async () => [] });
  const service = new ManagerMcpService({ journal, digest, execute: (...args) => controller.execute(...args) });
  let request = 0;
  /** One Agent tool call with a fresh request identity unless one is given. */
  const call = (command, args, requestId = `request-${++request}`) => service.command(authority, turn, command, { requestId, arguments: args });
  /** ADR-393: the same call from the Agent's human session, which reads designs while project coordination designs. */
  const humanCall = (command, args, requestId = `request-${++request}`) => service.command({ ...authority, sessionKind: "human" }, turn, command,
    { requestId, arguments: args });
  return { events, designs, call, humanCall, context, project };
}

/** Run the design tool contracts. */
export async function verifyContract() {
  const fixtures = new FakeProjectDesignFactory();

  await assertContractCase("UI-175/FR-TOOL-001: the Agent designs screens, reads them back with an outline, and changes a design after the human's edit at its current revision", async () => {
    const f = fixture();
    const empty = await f.call("design_list", {});
    assert.deepEqual(empty.designs, []);
    assert.match(empty.guidance, /design_write when the human wants to see what people will use/u);
    const designed = await f.call("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() });
    assert.equal(designed.status, "recorded");
    assert.equal(designed.cite, "Designs/emberfall");
    const { savedAt, ...summary } = designed.design;
    assert.deepEqual(summary, { name: "emberfall", title: "Emberfall screens", screens: 2, revision: 1, savedBy: "agent" });
    assert.match(savedAt, /^2026-10-06T12:00:\d\d\.000Z$/u);
    assert.match(designed.attention, /Designs\/emberfall is in Design mode, where they can edit its screens/u);
    assert.match(designed.attention, /expectedRevision 1/u);
    const read = await f.call("design_read", { name: "emberfall" });
    assert.equal(read.cite, "Designs/emberfall");
    assert.deepEqual(read.design.tokens.colors.primary, "#f97316");
    assert.match(read.outline, /^Designs\/emberfall, revision 1: "Emberfall screens", saved by the Agent\./u);
    assert.ok(read.outline.split("\n").includes('  - Heading game-name: "Emberfall" (align center, color primary)'), read.outline);
    // The human edits the design in Design mode; the Agent's stale write is refused with how to recover, and its read says who saved last.
    await f.designs.save({ name: "emberfall", expectedRevision: 1, document: parseProjectDesignDocument(fixtures.gameScreens({ title: "Emberfall, the human's" })),
      idempotencyKey: "human-save-1" }, humanAuthority);
    const stale = await f.call("design_write", { name: "emberfall", expectedRevision: 1, design: fixtures.gameScreens({ title: "Emberfall, v2" }) });
    assert.deepEqual([stale.status, stale.code, stale.statusCode], ["rejected", "DESIGN_REVISION_CONFLICT", 409]);
    assert.match(stale.instruction, /the human may have edited it in Design mode\. Read it again with design_read, keep their changes/u);
    const reread = await f.call("design_read", { name: "emberfall" });
    assert.deepEqual([reread.design.revision, reread.design.savedBy, reread.design.title], [2, "human", "Emberfall, the human's"]);
    assert.match(reread.outline, /saved by the human\./u);
    const changed = await f.call("design_write", { name: "emberfall", expectedRevision: 2, design: fixtures.gameScreens({ title: "Emberfall, v3" }) });
    assert.equal(changed.design.revision, 3);
    assert.equal((await f.call("design_read", { name: "emberfall", revision: 1 })).design.title, "Emberfall screens");
    await f.call("design_write", { name: "sign-in", expectedRevision: 0, design: fixtures.signIn() });
    assert.deepEqual((await f.call("design_list", {})).designs.map(({ name, revision, savedBy }) => [name, revision, savedBy]),
      [["sign-in", 1, "agent"], ["emberfall", 3, "agent"]]);
  });

  await assertContractCase("UI-175/FR-TOOL-001/NFR-REL-001: design tools refuse with a code and a repair hint, replay a retried write and remove at the current revision", async () => {
    const f = fixture();
    const refusal = async (design, name = "refused") => {
      const { status, code, statusCode, instruction } = await f.call("design_write", { name, expectedRevision: 0, design });
      return [status, code, statusCode, instruction];
    };
    // A refused document says where it went wrong and what that place takes, so the Agent repairs it in one try.
    const settings = fixtures.settings();
    assert.deepEqual(await refusal({ ...settings, screens: [{ ...settings.screens[0], content: [{ type: "Tabs", props: { id: "tabs", items: ["One", "Two"], active: "Three" } }] }] }),
      ["rejected", "DESIGN_PROP_INVALID", 400, "screens[0].content[0].props.active: one of its items"]);
    assert.deepEqual(await refusal({ ...settings, screens: [{ ...settings.screens[0], content: [{ type: "Image", props: { id: "hero", alt: "Hero", src: "https://example.com/a.png" } }] }] }),
      ["rejected", "DESIGN_PROP_UNKNOWN", 400, "screens[0].content[0].props.src: an Image takes alt, ratio, image, corners, shadow"]);
    assert.deepEqual(await refusal({ ...settings, tokens: { colors: { primary: "blue" } } }),
      ["rejected", "DESIGN_COLOR_INVALID", 400, "tokens.colors.primary: a color such as #2563eb"]);
    const [, nameCode, , nameHow] = await refusal(settings, "Bad Name");
    assert.deepEqual([nameCode, nameHow], ["DESIGN_NAME_INVALID", "A design's name is lowercase letters, digits and dashes, such as checkout."]);
    // A read is not journaled: its refusal comes back as the typed error, with the same hint.
    await assert.rejects(f.call("design_read", { name: "missing" }), (error) => error.orchestraReasonCode === "DESIGN_NOT_FOUND" && error.statusCode === 404
      && /design_list names the project's designs/u.test(error.orchestraInstruction));
    // A retried write with the same request returns its committed result.
    const first = await f.call("design_write", { name: "settings", expectedRevision: 0, design: settings }, "request-same");
    const again = await f.call("design_write", { name: "settings", expectedRevision: 0, design: settings }, "request-same");
    assert.deepEqual(again, first);
    const stale = await f.call("design_remove", { name: "settings", expectedRevision: 2 });
    assert.deepEqual([stale.code, stale.statusCode], ["DESIGN_REVISION_CONFLICT", 409]);
    const removed = await f.call("design_remove", { name: "settings", expectedRevision: 1 });
    assert.deepEqual([removed.status, removed.removed, removed.revision], ["recorded", "Designs/settings", 2]);
    assert.deepEqual((await f.call("design_list", {})).designs, []);
    await assert.rejects(f.call("design_read", { name: "settings" }), (error) => error.orchestraReasonCode === "DESIGN_NOT_FOUND");
  });

  await assertContractCase("ADR-389/UI-175/FR-TOOL-001: the Agent writes one screen while a subagent writes another; the same screen changed since its read is refused, and links ahead are warnings", async () => {
    const f = fixture();
    await f.call("design_write", { name: "checkout", expectedRevision: 0, design: fixtures.checkout() });
    // A subagent saves the pay screen after the Agent read revision 1.
    const subagentAuthority = { ...humanAuthority, actor: { kind: "agent", id: "designer.sub-1a2b", agentAttemptId: "attempt-sub" }, subagent: true };
    const pay = fixtures.checkout().screens[1];
    const bySubagent = await f.designs.saveScreen({ name: "checkout", baseRevision: 1, screen: { ...pay, title: "Payment" }, idempotencyKey: "sub-pay" }, subagentAuthority);
    assert.deepEqual([bySubagent.state.version, bySubagent.state.savedBy], [2, { kind: "subagent", id: "designer.sub-1a2b" }]);
    // The Agent, still on revision 1, writes the cart screen: it merges into revision 2 and keeps the subagent's pay screen.
    const cart = { id: "cart", title: "Your cart", device: "phone", content: [{ type: "Button", props: { id: "next", label: "Pay", goesTo: "pay" } },
      { type: "Link", props: { id: "help", text: "Help", goesTo: "help" } }] };
    const merged = await f.call("design_screen_write", { name: "checkout", baseRevision: 1, screen: cart });
    assert.deepEqual([merged.status, merged.design.revision, merged.design.savedBy, merged.warnings],
      ["recorded", 3, "agent", ["screens[0].content[1].props.goesTo: this design has no screen help yet"]]);
    assert.match(merged.attention, /or write one screen with design_screen_write/u);
    const read = (await f.call("design_read", { name: "checkout" })).design;
    assert.deepEqual(read.screens.map(({ id, title }) => [id, title]), [["cart", "Your cart"], ["pay", "Payment"], ["done", "Done"]]);
    // Its outline says where each link goes and marks a screen not designed yet.
    const outline = (await f.call("design_read", { name: "checkout" })).outline;
    assert.ok(outline.split("\n").includes('- Button next: "Pay" (goes to screen pay)'), outline);
    assert.ok(outline.split("\n").includes('- Link help: "Help" (goes to screen help, not designed yet)'), outline);
    // The pay screen changed after revision 1, so the Agent's write of it from that read is refused with how to recover.
    const stale = await f.call("design_screen_write", { name: "checkout", baseRevision: 1, screen: pay });
    assert.deepEqual([stale.status, stale.code, stale.statusCode], ["rejected", "DESIGN_SCREEN_CONFLICT", 409]);
    assert.equal(stale.instruction, "screen pay: changed after the revision you read; read the design again and keep those changes");
    // A screen with a problem names it `screen`; a design that does not exist, or a revision it never had, says what to do.
    const broken = await f.call("design_screen_write", { name: "checkout", baseRevision: 3, screen: { ...cart, content: [{ type: "Icon", props: { id: "i" } }] } });
    assert.deepEqual([broken.code, broken.instruction], ["DESIGN_PROP_INVALID", "screen.content[0].props.name: required for an Icon"]);
    const missing = await f.call("design_screen_write", { name: "nowhere", baseRevision: 1, screen: cart });
    assert.deepEqual([missing.code, missing.statusCode], ["DESIGN_NOT_FOUND", 404]);
    const ahead = await f.call("design_screen_write", { name: "checkout", baseRevision: 9, screen: cart });
    assert.deepEqual([ahead.code, ahead.statusCode], ["DESIGN_REVISION_INVALID", 400]);
    // A retried screen write with the same request returns its committed result.
    const once = await f.call("design_screen_write", { name: "checkout", baseRevision: 3, screen: { ...cart, title: "Basket" } }, "request-screen");
    assert.deepEqual(await f.call("design_screen_write", { name: "checkout", baseRevision: 3, screen: { ...cart, title: "Basket" } }, "request-screen"), once);
    // The overview names the subagent that saved a design.
    await f.designs.saveScreen({ name: "checkout", baseRevision: once.design.revision, screen: { ...pay, title: "Pay now" }, idempotencyKey: "sub-pay-2" }, subagentAuthority);
    assert.deepEqual((await f.call("get_project_context", {})).designs.map(({ cite, savedBy, savedByAgent }) => [cite, savedBy, savedByAgent]),
      [["Designs/checkout", "subagent", "designer.sub-1a2b"]]);
  });

  await assertContractCase("ADR-389 stage B/UI-175/FR-TOOL-001: a design's outline lists its components once and names what each place uses and each image shows; refusals say what a design has", async () => {
    const f = fixture();
    const written = await f.call("design_write", { name: "storefront", expectedRevision: 0, design: fixtures.storefront() });
    assert.equal(written.status, "recorded");
    const { design, outline } = await f.call("design_read", { name: "storefront" });
    assert.deepEqual(design.components.map(({ id }) => id), ["header", "product-card"]);
    const lines = outline.split("\n");
    assert.ok(lines.includes("- Component top (uses component header)"), outline);
    assert.ok(lines.includes('Component header: "Header", placed by Component blocks; changing it changes every place it is used'), outline);
    assert.ok(lines.includes(`  - Image logo: "Shop logo" (ratio 1:1, shows image ${fixtures.logoImage})`), outline);
    // The components come once, after every screen.
    assert.ok(lines.findIndex((line) => line.startsWith("Component header:")) > lines.findIndex((line) => line.startsWith("Screen cart:")), outline);
    // A screen written alone places the design's components; one naming a component the design lacks is told the ones it has.
    const placed = await f.call("design_screen_write", { name: "storefront", baseRevision: 1, screen: { id: "cart", title: "Cart",
      content: [{ type: "Component", props: { id: "top", use: "header" } }] } });
    assert.deepEqual([placed.status, placed.design.revision], ["recorded", 2]);
    assert.deepEqual((await f.call("design_read", { name: "storefront" })).design.components, design.components);
    const unknown = await f.call("design_screen_write", { name: "storefront", baseRevision: 2, screen: { id: "cart", title: "Cart",
      content: [{ type: "Component", props: { id: "top", use: "footer" } }] } });
    assert.deepEqual([unknown.status, unknown.code, unknown.instruction], ["rejected", "DESIGN_COMPONENT_UNKNOWN",
      "screen.content[0].props.use: one of this design's components: header, product-card"]);
    // An image is named, never fetched: a URL is refused with what an image is.
    const url = await f.call("design_write", { name: "storefront", expectedRevision: 2, design: { ...fixtures.storefront(), screens: [{ id: "shop", title: "Shop",
      content: [{ type: "Image", props: { id: "hero", alt: "Hero", image: "https://example.com/a.png" } }] }] } });
    assert.deepEqual([url.code, url.instruction], ["DESIGN_PROP_INVALID",
      "screens[0].content[0].props.image: an image the project holds, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP"]);
  });

  await assertContractCase("ADR-390/UI-175/FR-TOOL-001: a phone design's outline names its bars, a placed component's settings, overlays, maps and ratings; a stale setting is refused by name", async () => {
    const f = fixture();
    assert.equal((await f.call("design_write", { name: "courier", expectedRevision: 0, design: fixtures.phoneApp() })).status, "recorded");
    const { design, outline } = await f.call("design_read", { name: "courier" });
    assert.deepEqual(design.screens[1].bottom[0].props.set, { "t-home": { variant: "quiet" }, "t-dish": { variant: "primary" } });
    const lines = outline.split("\n");
    for (const line of ["- Top bar, pinned to the screen's top edge:", '  - NavBar app-bar: "Courier"', "- Stack kitchens (direction row, scrolls sideways)",
      "    - Rating noodle-stars: 4.5 of 5 stars (count 1,284 reviews, size small)", '- Map courier: "12 Baker Street" (ratio 4:3, a route to the pin)',
      '- Modal size-sheet: "Choose a size" (drawn over the screen, the rest dimmed, a sheet along the screen\'s bottom edge)',
      "- Bottom bar, pinned to the screen's bottom edge:", "  - Component tab-bar (uses component tab-bar, here t-home variant quiet; t-dish variant primary)"]) {
      assert.ok(lines.includes(line), `${line}\n${outline}`);
    }
    // Each bar sits with its screen: the top bar right after the screen's line, the bottom bar after its content.
    assert.equal(lines[lines.indexOf('Screen home: "Home" (phone)') + 1], "- Top bar, pinned to the screen's top edge:");
    assert.equal(lines[lines.indexOf('Screen dish: "Spicy beef noodles" (phone)') - 2], "- Bottom bar, pinned to the screen's bottom edge:");
    // A screen written alone keeps a setting only for a block its component has.
    const stale = await f.call("design_screen_write", { name: "courier", baseRevision: 1, screen: { ...fixtures.phoneApp().screens[0],
      bottom: [{ type: "Component", props: { id: "tab-bar", use: "tab-bar", set: { "t-orders": { variant: "primary" } } } }] } });
    assert.deepEqual([stale.status, stale.code, stale.instruction], ["rejected", "DESIGN_PROP_INVALID",
      "screen.bottom[0].props.set.t-orders: not a block of component tab-bar; its blocks are tabs, t-home, t-dish"]);
    // Forty screens fit in one design; the forty-first is refused with what to do.
    const forty = { title: "Forty", screens: Array.from({ length: 40 }, (_, index) => ({ id: `s${index}`, title: `Screen ${index}`, device: "phone", content: [] })) };
    assert.equal((await f.call("design_write", { name: "forty", expectedRevision: 0, design: forty })).status, "recorded");
    const more = await f.call("design_write", { name: "forty", expectedRevision: 1, design: { ...forty, screens: [...forty.screens, { id: "s40", title: "Screen 40", content: [] }] } });
    assert.deepEqual([more.code, more.instruction], ["DESIGN_SCREEN_LIMIT", "screens: at most 40; move some screens into another design"]);
  });

  await assertContractCase("ADR-403/UI-175/FR-TOOL-001: a design in its full look reads back with its fonts, scale, gradients, pictures behind blocks and display type in the outline", async () => {
    const f = fixture();
    assert.equal((await f.call("design_write", { name: "landing", expectedRevision: 0, design: fixtures.landing() })).status, "recorded");
    const { design, outline } = await f.call("design_read", { name: "landing" });
    assert.deepEqual([design.tokens.font, design.tokens.headingFont, design.tokens.scale], ["inter", "playfair-display", "expressive"]);
    const lines = outline.split("\n");
    assert.equal(lines[1], "Tokens: primary #b45309, background #fffbf5, surface #ffffff, text #1c1917, muted #78716c, accent #f59e0b, danger #dc2626; "
      + "font inter, headings in playfair-display; type scale expressive; corner radius 14px; spacing unit 8px. For code, as one token file: design_read with tokens: true.");
    for (const line of [`- Stack hero (gap 4, padding 12, justify end, picture ${fixtures.heroImage} behind its blocks, minHeight tall)`,
      '  - Text hero-eyebrow: "Small-batch coffee" (color accent, variant eyebrow)',
      '  - Heading hero-title: "Roasted by hand, poured with care" (size hero, weight black, tracking tight)',
      '  - Button shop-now: "Shop the roast" (size large, goes to screen shop, corners pill)', "  - Grid story-grid (gap 8, template 1:2, align center)",
      `    - Image farmer: "A farmer holding ripe coffee cherries" (ratio 3:4, shows image ${fixtures.photoImage}, corners arch, shadow soft)`,
      '      - Heading story-title: "From one farm to your cup" (level 2, size large, uppercase, tracking wide)',
      "- Stack band (padding 10, align center, background text, background blends into primary, pattern dots)",
      "- Stack plans-section (gap 6, padding 12, maxWidth wide)",
      "    - Card plan-house (background primary, background blends into accent, shadow dramatic, corners large)",
      `    - Card plan-office (picture ${fixtures.photoImage} behind its blocks, tint light, corners square)`]) {
      assert.ok(lines.includes(line), `${line}\n${outline}`);
    }
    // A design without the new tokens reads as before, and a wireframe says it leaves the look out.
    await f.call("design_write", { name: "emberfall", expectedRevision: 0, design: { ...fixtures.gameScreens(), wireframe: true } });
    const plain = (await f.call("design_read", { name: "emberfall" })).outline.split("\n");
    assert.match(plain[1], /; font rounded; corner radius 12px; spacing unit 8px\. For code, as one token file: design_read with tokens: true\.$/u);
    assert.equal(plain[2], "Drawn as a wireframe: greys, outlined controls and crossed image boxes, without gradients, patterns or pictures. Build the structure and "
      + "words; the tokens and the blocks' look are the design once the wireframe is turned off.");
  });

  await assertContractCase("ADR-476/UI-175/FR-TOOL-001: design_read with tokens gives the design's look as one Design Tokens 2025.10 file and the Style Dictionary configuration that builds it", async () => {
    const f = fixture();
    assert.equal((await f.call("design_write", { name: "landing", expectedRevision: 0, design: fixtures.landing() })).status, "recorded");
    const read = await f.call("design_read", { name: "landing", tokens: true });
    assert.deepEqual([read.cite, read.revision, read.format, read.file], ["Designs/landing", 1, "Design Tokens 2025.10", "design-tokens/landing.tokens.json"]);
    const { tokens } = read;
    assert.equal(tokens.$schema, "https://www.designtokens.org/schemas/2025.10/format.json");
    assert.equal(tokens.$description, "The look of Designs/landing (" + (await f.call("design_read", { name: "landing" })).design.title + ") at revision 1.");
    assert.equal(tokens.color.$type, "color");
    assert.deepEqual(Object.keys(tokens.color).filter((key) => !key.startsWith("$")), ["primary", "background", "surface", "text", "muted", "accent", "danger"]);
    assert.deepEqual(tokens.color.primary.$value, { colorSpace: "srgb", components: [0.7059, 0.3255, 0.0353], hex: "#b45309" });
    assert.deepEqual([tokens.color.surface.$value.components, tokens.color.text.$value.hex], [[1, 1, 1], "#1c1917"]);
    assert.deepEqual(tokens.font, { $type: "fontFamily", body: { $value: ["Inter Variable", "ui-sans-serif", "system-ui", "Segoe UI", "sans-serif"] },
      heading: { $value: ["Playfair Display Variable", "ui-serif", "Georgia", "serif"] } });
    assert.deepEqual([tokens.radius, tokens.spacing], [{ $type: "dimension", $value: { value: 14, unit: "px" } }, { $type: "dimension", $value: { value: 8, unit: "px" } }]);
    assert.deepEqual(tokens.$extensions, { "orchestra.design": { cite: "Designs/landing", revision: 1, scale: "expressive", font: "inter",
      headingFont: "playfair-display", fontPackages: ["@fontsource-variable/inter", "@fontsource-variable/playfair-display"] } });
    // Token and group names are plain words: the format reserves $ and forbids dots and braces in names.
    const names = (group) => Object.entries(group).flatMap(([key, value]) => key.startsWith("$") ? [] : [key, ...("$value" in value ? [] : names(value))]);
    for (const name of names(tokens)) assert.match(name, /^[a-z]+$/u);
    assert.deepEqual(read.styleDictionary, { file: "design-tokens/landing.style-dictionary.json",
      config: { source: ["design-tokens/landing.tokens.json"], usesDtcg: true, platforms: { css: { transformGroup: "css", buildPath: "design-tokens/",
        files: [{ destination: "landing.css", format: "css/variables" }, { destination: "landing.theme.css", format: "css/variables", options: { selector: "@theme" } }] } } },
      command: "npx style-dictionary@5 build --config design-tokens/landing.style-dictionary.json" });
    assert.match(read.next, /the \.theme\.css file in Tailwind v4\) and install the fontPackages/u);
    // ADR-480: the token rules come with the file, one file for every design, run at an exact Stylelint version without plugins.
    assert.deepEqual([read.stylelint.file, Object.keys(read.stylelint.config.rules)], ["design-tokens/stylelint.json",
      ["color-no-hex", "color-named", "function-disallowed-list", "declaration-property-value-allowed-list"]]);
    assert.deepEqual(read.stylelint.config.rules["declaration-property-value-allowed-list"][0], {
      "/^border(-[a-z]+)*-radius$/": ["/var\\(--/", "0", "50%", "inherit", "initial", "unset"],
      "/^(padding|margin|gap|row-gap|column-gap)(-[a-z]+)*$/": ["/var\\(--/", "0", "auto", "inherit", "initial", "unset"] });
    assert.equal(read.stylelint.command, "npx --yes stylelint@18.1.0 \"**/*.css\" --config design-tokens/stylelint.json --ignore-pattern design-tokens/ "
      + "--ignore-pattern dist/ --ignore-pattern build/ --ignore-pattern out/ --ignore-pattern coverage/ --ignore-pattern .next/ --allow-empty-input");
    assert.match(read.next, /Save the rules at stylelint\.file and run stylelint\.command before you report/u);
    // An earlier revision reads too; a design without a heading font heads in its body font, and a system font needs no package.
    await f.call("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() });
    const game = (await f.call("design_read", { name: "emberfall", revision: 1, tokens: true })).tokens;
    assert.deepEqual([game.font.body.$value[0], game.font.heading.$value[0], game.$extensions["orchestra.design"].fontPackages, game.radius.$value.value],
      ["Nunito Variable", "Nunito Variable", ["@fontsource-variable/nunito"], 12]);
    const gameTokens = (await f.call("design_read", { name: "emberfall", revision: 1 })).design.tokens;
    const system = projectDesignTokenFile({ name: "plain", revision: 4, title: "Plain", tokens: { ...gameTokens, font: "sans" } });
    assert.deepEqual([system.font.heading.$value, "fontPackages" in system.$extensions["orchestra.design"], system.$extensions["orchestra.design"].scale],
      [["ui-sans-serif", "system-ui", "Segoe UI", "sans-serif"], false, "regular"]);
    assert.throws(() => projectDesignTokenFile({ name: "bad", revision: 1, title: "Bad", tokens: { ...gameTokens, colors: { ...gameTokens.colors, primary: "red" } } }),
      /DESIGN_TOKEN_COLOR_INVALID/u);
    await assert.rejects(f.call("design_read", { name: "missing", tokens: true }), (error) => error.orchestraReasonCode === "DESIGN_NOT_FOUND");
    // Build Tasks are pointed at the file: by the outline every Task citing a design carries, the tool and the Agent's guidance.
    assert.match((await f.call("design_read", { name: "landing" })).outline.split("\n")[1], /spacing unit 8px\. For code, as one token file: design_read with tokens: true\.$/u);
    const registered = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => registered.set(name, definition) });
    assert.match(registered.get("design_read").inputSchema.tokens.description, /one standard token file \(Design Tokens 2025\.10\) with a Style Dictionary configuration/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /its tokens the project's theme variables, built from its token file \(design_read with tokens: true\) with Style Dictionary/u);
  });

  await assertContractCase("Numbered design rows save the same editable drawing as literal SVG and HTML", async () => {
    const f = fixture();
    const tools = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => tools.set(name, definition) });
    const schema = tools.get("design_write").inputSchema.htmlParts;
    const rows = Array.from({ length: 48 }, (_, i) => [i * 2, i % 6 + 1, i % 2 ? "#de5414" : "#efdf86"]);
    const dots = { id: "dots", html: '<circle cx="{{0}}" cy="{{1}}" r="{{1}}" fill="{{2}}"/>', rows };
    const label = { id: "legend", html: '<p>{{1}} ({{0}})</p>', rows: [[12, "Leaves"], [4, "Trees"]] };
    const scene = "<svg>" + rows.map(([x, y, fill]) =>
      '<circle cx="' + x + '" cy="' + y + '" r="' + y + '" fill="' + fill + '"/>').join("") + "</svg>";
    const literal = "<main>" + scene + "<p>Leaves (12)</p><p>Trees (4)</p></main>";
    const html = "<main><svg>{{part:dots}}</svg>{{part:legend}}</main>";
    const screen = { id: "fall", title: "Fall", html };
    const design = { format: "html", title: "Park", screens: [screen] };
    const args = { name: "park", expectedRevision: 0, design, htmlParts: schema.parse([dots, label]) };
    const expanded = { ...args, design: { ...design, screens: [{ ...screen, html: literal }] } };
    delete expanded.htmlParts;
    assert.ok(Buffer.byteLength(JSON.stringify(args)) < Buffer.byteLength(JSON.stringify(expanded)) * 0.5);
    assert.equal((await f.call("design_write", args)).status, "recorded");
    const read = () => f.designs.read("tenant-1", "project-1", "park");
    assert.deepEqual((await read()).document, parseProjectDesignDocument(expanded.design));
    for (const change of [{ rows: [] }, { rows: Array(129).fill(rows[0]) }, { rows: [Array(9).fill(1)] },
      { rows: [[false]] }, { rows: [["x".repeat(257)]] }]) {
      assert.equal(schema.safeParse([{ ...dots, ...change }]).success, false);
    }
    for (const change of [{ rows: [] }, { values: ["1"] }, { rows: [[1, 2]] }, { rows: [[1, 2, 3, 4]] },
      { rows: [[1, 2, 'x" onload="x']] }, { rows: [[1, 2, "{{0}}"]] }, { rows: [[1, 2, null]] },
      { rows: Array(129).fill(rows[0]) }, { html: "{{0}}{{2}}" }, { html: "{{0}}{{8}}" },
      { html: "{{value}}" }, { html: "{{part:legend}}" }, { html: "<script>{{0}}</script>", rows: [[1]] },
      { html: "{{0}}".repeat(400), rows: [["x".repeat(250)]] }]) {
      const result = await f.call("design_write", { ...args, expectedRevision: 1, htmlParts: [{ ...dots, ...change }, label] });
      assert.deepEqual([result.status, result.code], ["rejected", "DESIGN_HTML_INVALID"]);
    }
    assert.equal((await read()).version, 1);
  });

  await assertContractCase("UI-175/FR-TOOL-001: repeated authored fragments expand literally, once, before design validation", async () => {
    const f = fixture();
    const tools = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => tools.set(name, definition) });
    const schema = tools.get("design_write").inputSchema.htmlParts;
    const trees = { id: "trees", html: '<g transform="{{value}}"><circle r="12" fill="#346552"/></g>',
      values: ["translate(12 16)", "translate(20 9) scale(.8)"] };
    const label = { id: "label", html: "<p>Park $$</p>" };
    const design = { format: "html", title: "Park", screens: [
      { id: "start", title: "Walk", html: "<main>{{shared}}{{part:label}}</main>" },
      { id: "end", title: "Rest", html: '<main class="end">{{shared}}</main>' },
    ] };
    const args = { name: "park", expectedRevision: 0, design,
      sharedHtml: '<svg viewBox="0 0 50 50">{{part:trees}}</svg>', htmlParts: schema.parse([trees, label]) };
    assert.equal(schema.safeParse(Array(21).fill(label)).success, false);
    assert.equal(schema.safeParse([{ ...label, generate: "park" }]).success, false);
    const saved = await f.call("design_write", args, "plant-trees");
    assert.equal(saved.status, "recorded", JSON.stringify(saved));
    assert.deepEqual(await f.call("design_write", args, "plant-trees"), saved);
    const scene = '<svg viewBox="0 0 50 50"><g transform="translate(12 16)"><circle r="12" fill="#346552"/></g>'
      + '<g transform="translate(20 9) scale(.8)"><circle r="12" fill="#346552"/></g></svg>';
    const expected = parseProjectDesignDocument({ ...design, screens: [
      { ...design.screens[0], html: "<main>" + scene + label.html + "</main>" },
      { ...design.screens[1], html: '<main class="end">' + scene + "</main>" },
    ] });
    const read = () => f.designs.read("tenant-1", "project-1", "park");
    assert.deepEqual((await read()).document, expected);
    const write = changes => f.call("design_write", { ...args, expectedRevision: 1, ...changes });
    for (const bad of [
      [], [trees], [trees, label, { ...label, id: "unused" }], [trees, label, trees],
      Array.from({ length: 21 }, (_, index) => ({ ...label, id: "part-" + index })),
      [trees, label, { ...label, id: "shared" }], [trees, label, { ...label, id: "value" }],
      [trees, { ...label, html: "{{part:trees}}" }], [trees, { ...label, html: "{{shared}}" }],
      [trees, { ...label, html: "<script>bad()</script>" }], [trees, { ...label, html: "x".repeat(98_304) }],
      ...[{ html: "{{value}}{{value}}" }, { html: "no slot" }, { values: [] }, { values: Array(129).fill("1") },
        { values: ["x".repeat(257)] }, { values: ["{{shared}}"] }, { values: ['x" onclick="x'] },
        { values: ["<script>"] }, { values: ["&quot;"] }, { values: ["javascript:alert(1)"] },
        { html: "x".repeat(800) + "{{value}}", values: Array(128).fill("x") },
      ].map(change => [{ ...trees, ...change }, label]),
    ]) {
      const denied = await write({ htmlParts: bad });
      assert.deepEqual([denied.status, denied.code], ["rejected", "DESIGN_HTML_INVALID"]);
    }
    assert.equal((await write({ sharedHtml: "{{part:trees}}{{value}}" })).code, "DESIGN_HTML_INVALID");
    const amplified = await write({ sharedHtml: "{{part:art}}".repeat(5_000), htmlParts: [{ id: "art", html: "x".repeat(90_000) }, label] });
    assert.equal(amplified.code, "DESIGN_HTML_INVALID");
    const one = { ...design, screens: [{ ...design.screens[0], html: "<main>{{part:label}}</main>" }] };
    const missing = await f.call("design_write", { name: "map", expectedRevision: 0, design: one });
    assert.equal(missing.code, "DESIGN_HTML_INVALID");
    const unfilled = { ...one, screens: [{ ...one.screens[0], html: "<p>{{0}}</p>" }] };
    const incomplete = await f.call("design_write", { name: "map", expectedRevision: 0, design: unfilled });
    assert.equal(incomplete.code, "DESIGN_HTML_INVALID");
    const single = await f.call("design_write", { name: "map", expectedRevision: 0, design: one, htmlParts: [label] });
    assert.equal(single.status, "recorded");
    // The repeated fragment fits one screen, but the combined UTF-8 document exceeds the normal design budget.
    const large = { ...label, html: "\u2600".repeat(600) + "{{value}}", values: Array(100).fill("1") };
    const tooLarge = await write({ htmlParts: [large], sharedHtml: "{{part:label}}",
      design: { ...design, screens: ["a", "b", "c"].map(id => ({ id, title: id, html: "<main>{{shared}}</main>" })) } });
    assert.equal(tooLarge.code, "DESIGN_TOO_LARGE");
    const after = await read();
    assert.equal(after.version, 1);
    assert.deepEqual(after.document, expected);
  });

  await assertContractCase("UI-175/FR-TOOL-001: shared scene markup expands once into independently editable, validated HTML screens", async () => {
    const f = fixture();
    const tools = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => tools.set(name, definition) });
    const schema = tools.get("design_write").inputSchema.sharedHtml;
    assert.equal(schema.safeParse(undefined).success, true);
    assert.equal(schema.safeParse("x".repeat(98_305)).success, false);
    const sharedHtml = "<p>Same scene, $$ price</p>";
    const screens = [
      { id: "day", title: "Day", html: '<main>{{shared}}<a href="screen:night">Dim</a></main>' },
      { id: "night", title: "Night", html: '<main class="night">{{shared}}</main>' },
      { id: "map", title: "Map", html: "<p>Map</p>" },
    ];
    const design = { format: "html", title: "Tank", screens, css: ".night { color: #fff; }" };
    const args = { name: "tank", expectedRevision: 0, design, sharedHtml: schema.parse(sharedHtml) };
    const saved = await f.call("design_write", args, "save-states");
    assert.equal(saved.status, "recorded");
    assert.deepEqual(await f.call("design_write", args, "save-states"), saved);
    const read = async () => (await f.call("design_read", { name: args.name })).design;
    const full = await read();
    assert.equal(full.revision, 1);
    assert.equal(full.sharedHtml, undefined);
    assert.deepEqual(full.screens.map(screen => screen.html), [
      '<main><p>Same scene, $$ price</p><a href="screen:night">Dim</a></main>',
      '<main class="night"><p>Same scene, $$ price</p></main>', "<p>Map</p>",
    ]);
    const write = changes => f.call("design_write", { ...args, expectedRevision: 1, ...changes });
    for (const invalid of [
      { sharedHtml: "  " }, { sharedHtml: "<p>{{shared}}</p>" }, { sharedHtml: "<script>bad()</script>" },
      { sharedHtml: "x".repeat(98_304) }, { design: fixtures.gameScreens() },
      { design: { ...design, screens: [screens[0], screens[2]] } },
      { design: { ...design, screens: [screens[0], { ...screens[1], html: "{{shared}}{{shared}}" }] } },
    ]) {
      const denied = await write(invalid);
      assert.deepEqual([denied.status, denied.code], ["rejected", "DESIGN_HTML_INVALID"]);
    }
    // Every screen fits separately, but the expanded UTF-8 document is larger than 512 KiB.
    const oversized = await write({ sharedHtml: "\u2600".repeat(60_000),
      design: { ...design, screens: screens.map(s => ({ ...s, html: "<main>{{shared}}</main>" })) } });
    assert.equal(oversized.code, "DESIGN_TOO_LARGE");
    assert.deepEqual(await read(), full);
    const edit = await f.call("design_screen_write", { name: args.name, baseRevision: 1,
      screen: { ...screens[1], html: "<p>New night</p>" } });
    assert.equal(edit.design.revision, 2);
    assert.deepEqual((await read()).screens.map(s => s.html), [full.screens[0].html, "<p>New night</p>", "<p>Map</p>"]);
  });

  await assertContractCase("ADR-404/UI-175/FR-TOOL-001: the Agent writes an HTML design, reads a screen's markup with the stylesheet, and writes the stylesheet against its read", async () => {
    const f = fixture();
    const written = await f.call("design_write", { name: "bakery", expectedRevision: 0, design: fixtures.htmlBakery() });
    assert.deepEqual([written.status, written.design.revision, written.warnings], ["recorded", 1, undefined]);
    // A small design reads whole, with an outline that names each screen's headings, links and pictures.
    const whole = await f.call("design_read", { name: "bakery" });
    assert.deepEqual([whole.design.format, whole.design.screens.map(({ html }) => typeof html), whole.note], ["html", ["string", "string"], undefined]);
    const lines = whole.outline.split("\n");
    assert.ok(lines.some((line) => line.startsWith("Written in HTML and CSS: each screen's markup on one stylesheet")), whole.outline);
    assert.ok(lines.includes(`Screen home: "Home" (phone), 1 KiB of markup. Headings: "Bread worth waking for", "Today's bake". Links to: cart. Pictures: ${fixtures.photoImage}.`),
      whole.outline);
    // Naming a screen, by id or title, returns its markup with the stylesheet and the other screens without theirs.
    for (const screen of ["cart", "Cart"]) {
      const one = await f.call("design_read", { name: "bakery", screen });
      assert.deepEqual([one.design.css, one.design.screens.map(({ id, html }) => [id, html === undefined])], [whole.design.css, [["home", true], ["cart", false]]]);
      assert.match(one.note, /^The markup of screen cart with the stylesheet/u);
    }
    assert.match((await f.call("design_read", { name: "bakery", screen: "menu" })).note, /^This design has no screen menu; its screens are listed/u);
    // The stylesheet is written alone against the revision read; a second write from the same read is refused, and markup stays checked.
    const restyled = await f.call("design_screen_write", { name: "bakery", baseRevision: 1, css: ".pill { background: var(--design-primary); color: #fff; }" });
    assert.deepEqual([restyled.status, restyled.design.revision], ["recorded", 2]);
    const stale = await f.call("design_screen_write", { name: "bakery", baseRevision: 1, css: ".pill { color: red; }" });
    assert.deepEqual([stale.code, stale.statusCode], ["DESIGN_CSS_CONFLICT", 409]);
    const hostile = await f.call("design_screen_write", { name: "bakery", baseRevision: 2, screen: { id: "cart", title: "Cart", html: "<p>ok</p>\n<script>alert(1)</script>" } });
    assert.deepEqual([hostile.code, hostile.instruction], ["DESIGN_HTML_INVALID", "screen.html, line 2: <script>: scripts do not run in designs"]);
    // A screen and the stylesheet go together; links ahead are warnings.
    const about = await f.call("design_screen_write", { name: "bakery", baseRevision: 2, screen: { id: "about", title: "About", html: "<a href=\"screen:story\">Our story</a>" },
      css: ".pill { background: var(--design-accent); }" });
    assert.deepEqual([about.status, about.design.revision, about.warnings], ["recorded", 3, ["screens[2].html: a link to screen:story, which this design does not have yet"]]);
    const block = await f.call("design_screen_write", { name: "bakery", baseRevision: 3, screen: { id: "home", title: "Home", content: [{ type: "Divider", props: { id: "d" } }] } });
    assert.deepEqual([block.code, block.instruction], ["DESIGN_HTML_INVALID", "screen.content: an HTML design's screen holds its markup in html; leave content out"]);
    // ADR-490: words that will not read are warnings too, after the links ahead, and the save keeps them.
    const pale = await f.call("design_screen_write", { name: "bakery", baseRevision: 3, css: ".pill { background: var(--design-accent); } p { color: #b0b0b0; }" });
    assert.deepEqual([pale.status, pale.design.revision, pale.warnings.length, pale.warnings[0]],
      ["recorded", 4, 2, "screens[2].html: a link to screen:story, which this design does not have yet"]);
    assert.match(pale.warnings[1], /^css: p: color #b0b0b0 #b0b0b0 is \d+(?:\.\d)?:1 on the background and \d+(?:\.\d)?:1 on a surface; words need 4\.5:1\.$/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /A save's warnings name links to screens not designed yet and words that will not read on their fill/u);
    // ADR-494: design_read carries the same warnings, so a review at the join reads them without a screenshot of every screen.
    assert.deepEqual((await f.call("design_read", { name: "bakery" })).warnings, pale.warnings);
    assert.equal((await f.call("design_read", { name: "bakery", revision: 1 })).warnings, undefined);
  });

  await assertContractCase("UI-175/PM-125: the Agent's overview names each design, who saved it last and how to build from it", async () => {
    const f = fixture();
    assert.equal((await f.call("get_project_context", {})).designs, undefined);
    await f.call("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() });
    await f.designs.save({ name: "sign-in", expectedRevision: 0, document: parseProjectDesignDocument(fixtures.signIn()), idempotencyKey: "human-save-1" }, humanAuthority);
    const overview = await f.call("get_project_context", {});
    assert.deepEqual(overview.designs, [
      { cite: "Designs/sign-in", title: "Sign in", screens: 1, revision: 1, savedBy: "human" },
      { cite: "Designs/emberfall", title: "Emberfall screens", screens: 2, revision: 1, savedBy: "agent" }]);
    assert.equal(overview.omittedDesigns, 0);
    assert.equal(overview.designGuidance, MANAGER_DESIGN_GUIDANCE);
    assert.match(MANAGER_DESIGN_GUIDANCE, /read a design again before you change it, and keep their changes/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /In build Tasks, cite Designs\/<name> and the screens each outcome needs/u);
    // ADR-495: when the Agent designs screens itself, its own helper agents write them side by side, one screen each, and do nothing else.
    assert.match(MANAGER_DESIGN_GUIDANCE, /When you design screens yourself, settle the look and stylesheet first, then run your runtime's own helper agents side by side, one screen each with design_screen_write; they write only the screens you give them and never file, change or decide work\./u);
    // ADR-494: one design Task per screen, filed together so they run side by side, and one review at the join.
    assert.match(MANAGER_DESIGN_GUIDANCE, /file one Task per screen in one delegate_work so they run side by side, citing Designs\/<name> and the screen each writes with design_screen_write; review them at the request's join from design_read and the saves' warnings\./u);
    // ADR-404: new designs are HTML and CSS whose screens link by screen:<id>; a block design keeps goesTo and links.
    assert.match(MANAGER_DESIGN_GUIDANCE, /Write new designs in HTML and CSS \(format html\): each screen's markup on one stylesheet/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Link screens with href="screen:<id>" so the human can click through them/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Put the look in the stylesheet on the tokens' custom properties, such as var\(--design-primary\)/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /A design written in blocks keeps the block catalog: link its screens with goesTo and links/u);
    // ADR-403: a design starts in its full look, in a visual direction the Agent chooses, with generated pictures; a wireframe only when asked.
    assert.doesNotMatch(MANAGER_DESIGN_GUIDANCE, /Start a new product's screens as a wireframe/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Draw every design in its full look from the start; draw a wireframe only when the human asks for one or to settle a structure first/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Set designSkill on UI assignments: choose interface-design for a product workflow, frontend-design for a branded or public page, or impeccable to improve an existing interface/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Reuse the project's saved design direction, tokens, components and the human's edits/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /any Task, design_guide\(\) lists guides and design_guide\(\{skill\}\) reads one on demand/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /Preview and use the available Chrome DevTools audits for accessibility and performance/u);
    // ADR-494: pictures wait as slots for a round of their own, and a screenshot is for the first screen of a new look.
    assert.match(MANAGER_DESIGN_GUIDANCE, /Leave pictures as slots while screens are designed and fill them in a round of their own when the human asks: file those design Tasks with artifactPolicy projectOutput, and each subagent makes the pictures with generate_image, delivers them and names each as deliverable:<its Task id>\/<path>\./u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /look at the first screen of a new look, such as the Home screen, check it and its primary action against the saved direction and fix material issues; for other screens rely on the saves' warnings and look only when one or a doubt calls for it\./u);
    assert.doesNotMatch(MANAGER_DESIGN_GUIDANCE, /inspect it again before reporting/u);
    // ADR-390: phone screens pin their bars, a placed component sets what differs there, and dialogs draw over the screen.
    assert.match(MANAGER_DESIGN_GUIDANCE, /pin an app bar in a screen's top and a tab bar in its bottom, and draw dialogs and sheets over a screen with a Modal's overlay/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /a Component block's set changes its component's blocks where it is placed, such as the active tab on each screen/u);
    // It names at most eight, counts the rest and stays within the overview's budget.
    for (let index = 0; index < 8; index += 1) await f.call("design_write", { name: `screen-${index}`, expectedRevision: 0, design: fixtures.settings() });
    const crowded = managerContextOverview(await f.context(), { projectId: "project-1", manager: f.project.team.manager, consultants: [] });
    assert.deepEqual([crowded.designs.length, crowded.omittedDesigns, crowded.designs[0].cite], [8, 2, "Designs/screen-7"]);
    assert.ok(new TextEncoder().encode(JSON.stringify(crowded)).length <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "agentOverviewKib"));
  });

  await assertContractCase("ADR-360/UI-175: a message from Design mode reaches the Agent citing the design, its revision, screen and block, and steered input says the same in words", () => {
    const focus = { name: "emberfall", revision: 2, screenId: "title", blockId: "play" };
    assert.deepEqual(projectDesignFocusForAgent(focus), { cite: "Designs/emberfall", revision: 2, screen: "title", block: "play" });
    assert.deepEqual(projectDesignFocusForAgent({ name: "emberfall", revision: 2, screenId: "hud" }), { cite: "Designs/emberfall", revision: 2, screen: "hud" });
    assert.equal(projectDesignFocusNote(focus), "In Design mode the human has Designs/emberfall open at revision 2, on screen title, with block play selected.");
    assert.equal(projectDesignFocusNote({ name: "emberfall", revision: 2, screenId: "hud" }), "In Design mode the human has Designs/emberfall open at revision 2, on screen hud.");
    // The overview tells the Agent what such a message means and how to answer it.
    assert.match(MANAGER_DESIGN_GUIDANCE, /A human message with design was sent from Design mode/u);
    assert.match(MANAGER_DESIGN_GUIDANCE, /read it with design_read and write the next revision with design_write, which Design mode shows at once/u);
  });

  await assertContractCase("P10DUALAGENT-03/ADR-393: the human session reads designs as facts while project coordination designs them", async () => {
    const f = fixture();
    assert.deepEqual(await f.humanCall("design_list", {}), { designs: [],
      guidance: "No designs yet. Project coordination designs screens; when the human asks for some, forward it with forward_to_project." });
    await f.call("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() });
    const listed = await f.humanCall("design_list", {});
    assert.deepEqual(listed.designs.map(({ name }) => name), ["emberfall"]);
    assert.equal(listed.guidance, "Read one with design_read(name) and cite it as Designs/<name>. Project coordination and the human change them.");
    await assert.rejects(f.humanCall("design_write", { name: "emberfall", expectedRevision: 1, design: fixtures.gameScreens() }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });
    // The human session's overview names the designs without the coordinator's instructions for changing and building them.
    const identity = { projectId: "project-1", manager: f.project.team.manager, consultants: [] };
    const humanView = managerContextOverview({ ...await f.context(), sessionKind: "human" }, identity);
    assert.deepEqual(humanView.designs.map(({ cite }) => cite), ["Designs/emberfall"]);
    assert.deepEqual([humanView.designGuidance, humanView.coordination], [undefined, MANAGER_HUMAN_SESSION_OVERVIEW_NOTE]);
    assert.equal(managerContextOverview(await f.context(), identity).designGuidance, MANAGER_DESIGN_GUIDANCE);
  });

  await assertContractCase("ADR-360/UI-175/PM-122: a Task carries the outlines of the designs it cites, the screens it names first, at most two within their budget", () => {
    // Citations count in the order they first appear, once each, including a cited file; lookalikes do not.
    assert.deepEqual(citedDesignNames(["Build the title screen of Designs/emberfall, as in Designs/emberfall.json.",
      "Match Designs/sign-in; not myDesigns/x or Designs/Bad."]), ["emberfall", "sign-in"]);
    assert.deepEqual(citedDesignNames(["Designs/a Designs/b Designs/c"]), ["a", "b"]);
    assert.deepEqual(citedDesignNames(["No design here, only Diagrams/flow."]), []);
    const view = (name, document) => projectDesignView({ aggregateId: `project-design:project-1:${name}`, tenantId: "tenant-1", projectId: "project-1", name,
      version: 2, document: parseProjectDesignDocument(document), savedAt: "2026-10-06T12:00:00.000Z", savedBy: { kind: "agent", id: "lead" },
      createdAt: "2026-10-06T11:00:00.000Z" });
    // A Task naming no screen carries the whole outline in the design's own order.
    const game = view("emberfall", fixtures.gameScreens());
    assert.deepEqual(taskDesignOutlines([game], ["Build Designs/emberfall"]), [{ cite: "Designs/emberfall", revision: 2, outline: projectDesignOutline(game) }]);
    // A Task building the HUD gets that screen first, by id or by title, and is told the design's own order is in design_read.
    for (const words of ["Build the hud of Designs/emberfall", "Build the In-game HUD of Designs/emberfall"]) {
      const [{ outline }] = taskDesignOutlines([game], [words]);
      const lines = outline.split("\n");
      assert.equal(lines[2], "This Task's screens come first: hud. design_read shows the design's own order.");
      assert.ok(lines.findIndex((line) => line.startsWith("Screen hud:")) < lines.findIndex((line) => line.startsWith("Screen title:")), outline);
    }
    // Two large designs share the budget; each is cut at a line, keeps the named screen, and says how much remains and where to read it.
    const large = (name) => view(name, { title: `Large ${name}`, screens: Array.from({ length: 12 }, (_, screen) => ({ id: `screen-${screen}`, title: `Screen ${screen}`,
      content: Array.from({ length: 40 }, (_, block) => ({ type: "Text", props: { id: `s${screen}b${block}`, text: `Paragraph ${block} ${"of the long settings page ".repeat(4).trim()}` } })) })) });
    const outlines = taskDesignOutlines([large("one"), large("two")], ["Build screen-11 of Designs/one and Designs/two"]);
    const bytes = (value) => new TextEncoder().encode(value).length;
    assert.equal(outlines.length, 2);
    for (const { cite, outline } of outlines) {
      assert.ok(bytes(outline) <= limitAmount(DEFAULT_ADJUSTABLE_LIMITS, "taskDesignKib") / 2, `${cite}: ${bytes(outline)}`);
      assert.match(outline.split("\n").at(-1), new RegExp(`^… \\d+ more lines: read ${cite} with design_read\\.$`, "u"));
      assert.match(outline.split("\n")[3], /^Screen screen-11: "Screen 11" \(desktop\)$/u, "the named screen survives the cut");
    }
  });

  await assertContractCase("UI-175/FR-TOOL-001: the Agent's design_write tool describes every block of the catalog and every property it takes", () => {
    const registered = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => registered.set(name, definition) });
    const write = registered.get("design_write");
    const block = write.inputSchema.design.shape.screens.element.shape.content.unwrap().element;
    assert.deepEqual(block.shape.type.options, Object.keys(PROJECT_DESIGN_CATALOG));
    const catalog = block.shape.props.description;
    for (const [type, entry] of Object.entries(PROJECT_DESIGN_CATALOG)) {
      const described = catalog.match(new RegExp(`(?:^|[ ;.])${type}\\{([^}]*)\\}`, "u"))?.[1];
      assert.notEqual(described, undefined, type);
      for (const property of Object.keys(entry.props)) assert.match(described, new RegExp(`(?:^|[ ,])${property}(?:[*: ,(]|$)`, "u"), `${type}.${property}`);
    }
    // Every model gets the same schema; a written example parses.
    assert.equal(write.inputSchema.design.safeParse(fixtures.settings()).success, true);
    assert.equal(write.inputSchema.design.safeParse({ ...fixtures.settings(), screens: [] }).success, false);
    assert.match(write.description, /Subagents design too: to design several screens at once, write the design with its title, look and a stub for each screen/u);
    assert.match(registered.get("design_read").description, /the human may have edited it in Design mode/u);
    // ADR-389: the grown fixtures parse, and design_screen_write takes one screen against the revision read.
    assert.equal(write.inputSchema.design.safeParse(fixtures.dashboard()).success, true);
    const screenWrite = registered.get("design_screen_write");
    assert.deepEqual(Object.keys(screenWrite.inputSchema).sort(), ["baseRevision", "css", "name", "requestId", "screen"]);
    assert.equal(screenWrite.inputSchema.screen.safeParse(fixtures.checkout().screens[1]).success, true);
    assert.match(screenWrite.description, /refuses only when this same screen changed after baseRevision \(DESIGN_SCREEN_CONFLICT/u);
    // ADR-390: a phone design with bars, settings and the new blocks parses, and so does a screen with bars; a design holds up to forty screens.
    assert.equal(write.inputSchema.design.safeParse(fixtures.phoneApp()).success, true);
    assert.equal(screenWrite.inputSchema.screen.safeParse(fixtures.phoneApp().screens[1]).success, true);
    const screens = (count) => ({ title: "Many", screens: Array.from({ length: count }, (_, index) => ({ id: `s${index}`, title: `S${index}`, content: [] })) });
    assert.deepEqual([write.inputSchema.design.safeParse(screens(40)).success, write.inputSchema.design.safeParse(screens(41)).success], [true, false]);
    const screen = write.inputSchema.design.shape.screens.element.shape;
    assert.match(screen.top.description, /pinned to the screen's top edge/u);
    assert.match(screen.bottom.description, /pinned to the screen's bottom edge/u);
    assert.match(catalog, /For example, set \{"t-orders": \{"variant": "primary"\}/u);
    // ADR-403: the look's fonts, heading font and scale; a design starts in its full look, in a visual direction, and a wireframe only when asked.
    const tokens = write.inputSchema.design.shape.tokens.unwrap().shape;
    assert.deepEqual([tokens.font.unwrap().options, tokens.headingFont.unwrap().options, tokens.scale.unwrap().options],
      [[...PROJECT_DESIGN_FONTS], [...PROJECT_DESIGN_FONTS], [...PROJECT_DESIGN_SCALES]]);
    assert.equal(write.inputSchema.design.safeParse(fixtures.landing()).success, true);
    assert.match(write.inputSchema.design.shape.wireframe.description, /Only when the human asks for one or to settle a structure first; a design starts in its full look\./u);
    assert.doesNotMatch(write.description, /Start a new product's screens as a wireframe/u);
    assert.match(write.description, /Reuse the project's saved visual direction, tokens and components/u);
    assert.match(write.description, /an Image, or a Stack or Card behind its blocks, can show one of the project's own pictures/u);
    assert.match(catalog, /image is a picture drawn behind the blocks, named as an Image's, and tint veils it/u);
    // ADR-404: an HTML design parses with the same schema, its markup's rules travel on html and css, and its example is one.
    assert.equal(write.inputSchema.design.safeParse(fixtures.htmlBakery()).success, true);
    assert.match(write.description, /Write new designs in HTML and CSS \(format html\)/u);
    assert.match(screen.html.description, /A link goes to another screen of this design as href="screen:<id>"/u);
    assert.match(write.inputSchema.design.shape.css.description, /The tokens are custom properties: var\(--design-primary\)/u);
    const example = JSON.parse(write.inputSchema.design.description.match(/For example, a sign-in screen: (.*)\.$/su)[1]);
    assert.equal(parseProjectDesignDocument(example).format, "html");
    assert.match(screenWrite.description, /an HTML design's stylesheet \(css\) may go with it or alone/u);
    assert.equal(screenWrite.inputSchema.css.safeParse(".a { color: red; }").success, true);
    assert.match(registered.get("design_read").description, /For an HTML design, name a screen to read its markup with the stylesheet/u);
  });

  await assertContractCase("FR-TOOL-001/UI-175/P10DESIGN-08: a number with a fraction is a typed refusal that says where it is, never an outcome left unknown", async () => {
    const f = fixture();
    const fractional = (level) => ({ title: "Fractions", screens: [{ id: "home", title: "Home", device: "phone", content: [
      { type: "Stack", props: { id: "page", content: [{ type: "Heading", props: { id: "title", text: "Rated", level } }] } }] }] });
    // The Agent's write is refused before anything is journaled, naming the number, so the same request corrected is recorded.
    assert.deepEqual(await f.call("design_write", { name: "fractions", expectedRevision: 0, design: fractional(1.5) }, "request-fraction"), {
      status: "rejected", code: "MANAGER_TOOL_NUMBER_INVALID", statusCode: 400,
      instruction: "design.screens[0].content[0].props.content[0].props.level: a whole number. Round it, or write a value with a fraction as text where the tool takes text." });
    assert.equal((await f.call("design_write", { name: "fractions", expectedRevision: 0, design: fractional(2) }, "request-fraction")).status, "recorded");
    // Any tool's arguments: a fraction anywhere is refused the same way.
    assert.equal((await f.call("design_screen_write", { name: "fractions", baseRevision: 1.5,
      screen: { id: "home", title: "Home", content: [] } })).code, "MANAGER_TOOL_NUMBER_INVALID");
    // The design service refuses one from every writer by where it is, before it fingerprints the command: a person's or a subagent's
    // save, a screen write and a removal.
    await assert.rejects(f.designs.save({ name: "fractions", expectedRevision: 1, document: fractional(2.5), idempotencyKey: "human-fraction" }, humanAuthority),
      (error) => error.code === "DESIGN_PROP_INVALID" && error.detail === "screens[0].content[0].props.content[0].props.level: a whole number");
    await assert.rejects(f.designs.saveScreen({ name: "fractions", baseRevision: 1, idempotencyKey: "screen-fraction",
      screen: { id: "home", title: "Home", content: [{ type: "Spacer", props: { id: "gap", size: 2.5 } }] } }, humanAuthority),
    (error) => error.code === "DESIGN_PROP_INVALID" && error.detail === "screen.content[0].props.size: a whole number");
    await assert.rejects(f.designs.remove({ name: "fractions", expectedRevision: 1.5, idempotencyKey: "remove-fraction" }, humanAuthority),
      (error) => error.code === "DESIGN_REVISION_INVALID");
    assert.equal((await f.designs.read("tenant-1", "project-1", "fractions"))?.version, 1);
  });

  await assertContractCase("ADR-484/UI-175/FR-TOOL-001: the Agent browses the theme catalog, writes three suggestions with its first applied, and the human session reads the catalog but changes no look", async () => {
    const f = fixture();
    const all = await f.call("design_themes", {});
    assert.deepEqual([all.themes.length, all.matched, all.total], [20, PROJECT_DESIGN_THEMES.length, PROJECT_DESIGN_THEMES.length]);
    assert.match(all.guidance, /the first 20 are listed\. Add mode, mood, fits or color to see the rest\./u);
    assert.equal("upstream" in all.themes[0], false);
    const games = await f.call("design_themes", { mode: "dark", fits: "games" });
    assert.ok(games.matched > 0 && games.matched <= 20 && games.themes.every(({ mode, fits }) => mode === "dark" && fits.includes("games")));
    assert.match(games.guidance, /One shot and Guided select a fitting default for missing choices without prompting/u);
    assert.match(games.guidance, /Otherwise suggest three fitting themes with design_theme_write, your first choice first, then ask_human which to keep\./u);
    await assert.rejects(f.call("design_themes", { mood: "sleepy" }), (error) => error.orchestraReasonCode === "DESIGN_THEME_FILTER_INVALID"
      && error.statusCode === 400 && error.orchestraInstruction === `mood: ${PROJECT_DESIGN_THEME_MOODS.join(", ")}`);
    // ADR-393: the human session reads the catalog as a fact.
    assert.ok((await f.humanCall("design_themes", { mode: "light" })).themes.every(({ mode }) => mode === "light"));
    await f.call("design_write", { name: "ledger", expectedRevision: 0, design: fixtures.settings() });
    const suggestions = [{ theme: "nord", reason: "Calm for long sessions." }, { theme: "corporate", reason: "Familiar to finance teams." },
      { theme: "dim", reason: "Softer at night." }];
    const written = await f.call("design_theme_write", { name: "ledger", expectedRevision: 1, theme: "nord", suggestions });
    assert.deepEqual([written.status, written.theme, written.suggestions, written.design.revision, written.cite], ["recorded", "nord", ["nord", "corporate", "dim"], 2,
      "Designs/ledger"]);
    assert.match(written.attention, /Design mode's Themes/u);
    const read = await f.call("design_read", { name: "ledger" });
    assert.deepEqual([read.design.theme, read.design.themeSuggestions, read.design.tokens], ["nord", suggestions, projectDesignTheme("nord").tokens]);
    await assert.rejects(f.humanCall("design_theme_write", { name: "ledger", expectedRevision: 2, theme: "dim" }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });
    const unknown = await f.call("design_theme_write", { name: "ledger", expectedRevision: 2, theme: "no-such-theme" });
    assert.deepEqual([unknown.status, unknown.code, unknown.statusCode], ["rejected", "DESIGN_THEME_UNKNOWN", 400]);
    assert.match(unknown.instruction, /Name a theme by the id design_themes lists/u);
    const stale = await f.call("design_theme_write", { name: "ledger", expectedRevision: 1, theme: "dim" });
    assert.deepEqual([stale.code, stale.statusCode], ["DESIGN_REVISION_CONFLICT", 409]);
    // A whole-design write sends the theme fields back as design_read gave them, and keeps them.
    const rewritten = await f.call("design_write", { name: "ledger", expectedRevision: 2, design: { ...fixtures.settings(), tokens: read.design.tokens,
      theme: read.design.theme, themeSuggestions: read.design.themeSuggestions } });
    assert.equal(rewritten.status, "recorded");
    assert.deepEqual((await f.call("design_read", { name: "ledger" })).design.themeSuggestions, suggestions);
    // The tools' filters are the catalog's, and design_write's design takes the theme fields so a rewrite keeps them.
    const registered = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => registered.set(name, definition) });
    const themes = registered.get("design_themes");
    assert.deepEqual([themes.inputSchema.mood.unwrap().options, themes.inputSchema.fits.unwrap().options, themes.inputSchema.color.unwrap().options],
      [[...PROJECT_DESIGN_THEME_MOODS], [...PROJECT_DESIGN_THEME_FITS], [...PROJECT_DESIGN_THEME_COLORS]]);
    assert.equal(themes.annotations.readOnlyHint, true);
    const write = registered.get("design_theme_write");
    assert.deepEqual(Object.keys(write.inputSchema).sort(), ["expectedRevision", "name", "requestId", "suggestions", "theme"]);
    assert.match(write.description, /One shot, Guided or an explicit single step, fill gaps without prompting/u);
    assert.match(write.description, /Otherwise pick three themes .*then ask_human which to keep, with the three names as choices, and apply the one picked; unanswered, the first stays\./u);
    const parsed = registered.get("design_write").inputSchema.design.parse({ ...fixtures.settings(), theme: "nord", themeSuggestions: suggestions });
    assert.deepEqual([parsed.theme, parsed.themeSuggestions], ["nord", suggestions]);
  });

  await assertContractCase("ADR-485/UI-175/FR-TOOL-001: the Agent lists the design templates and starts a design from one on its theme or another, and the human session reads them but starts none", async () => {
    const f = fixture();
    const all = await f.call("design_templates", {});
    assert.deepEqual(all.templates.map(({ id }) => id), PROJECT_DESIGN_TEMPLATES.map(({ id }) => id));
    assert.deepEqual(all.templates[0], { id: "dashboard", name: "Dashboard", summary: PROJECT_DESIGN_TEMPLATES[0].summary, fits: ["dashboards"], device: "desktop",
      theme: "modern-minimal", themeName: projectDesignTheme("modern-minimal").name, screens: PROJECT_DESIGN_TEMPLATES[0].screens });
    assert.match(all.guidance, /start its design with design_from_template, then make every screen the product's own/u);
    assert.deepEqual((await f.call("design_templates", { fits: "games" })).templates.map(({ id }) => id), ["game-menus"]);
    await assert.rejects(f.call("design_templates", { fits: "spaceships" }), (error) => error.orchestraReasonCode === "DESIGN_THEME_FILTER_INVALID" && error.statusCode === 400);
    // ADR-393: the human session reads the templates as facts and forwards a request to start one.
    assert.match((await f.humanCall("design_templates", {})).guidance, /forward it with forward_to_project/u);
    await assert.rejects(f.humanCall("design_from_template", { name: "ledger", template: "dashboard" }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });

    const started = await f.call("design_from_template", { name: "ledger", template: "dashboard", theme: "nord", title: "Ledger", summary: "Books for small teams." });
    assert.deepEqual([started.status, started.cite, started.template, started.theme, started.design.revision, started.design.title],
      ["recorded", "Designs/ledger", "dashboard", "nord", 1, "Ledger"]);
    assert.deepEqual(started.screens, PROJECT_DESIGN_TEMPLATES[0].screens);
    assert.match(started.attention, /placeholder words\. Make it the product's own before you show it: each screen's words, data, pictures and links, changed with design_screen_edit or written with design_screen_write, or by design Tasks that cite its screens/u);
    const read = await f.call("design_read", { name: "ledger", screen: "overview" });
    assert.deepEqual([read.design.format, read.design.theme, read.design.summary, read.design.tokens], ["html", "nord", "Books for small teams.", projectDesignTheme("nord").tokens]);
    const saved = await f.designs.read("tenant-1", "project-1", "ledger");
    assert.deepEqual(saved.document, projectDesignTemplateDocument("dashboard", { theme: "nord", title: "Ledger", summary: "Books for small teams." }));
    assert.deepEqual([saved.savedBy.kind, saved.savedBy.id], ["agent", "lead"]);
    // On the template's own theme and title by default; a replay of the same request is the same design.
    const shop = await f.call("design_from_template", { name: "store", template: "shop" }, "request-shop");
    const shopTemplate = PROJECT_DESIGN_TEMPLATES.find(({ id }) => id === "shop");
    assert.deepEqual([shop.theme, shop.design.title, shop.design.screens], [shopTemplate.theme, shopTemplate.name, shopTemplate.screens.length]);
    assert.deepEqual(await f.call("design_from_template", { name: "store", template: "shop" }, "request-shop"), shop);
    // ADR-486: a design started from an adapted template keeps its licence notice, and the Agent is asked to keep it too.
    assert.doesNotMatch(shop.attention, /template-notice/u);
    const agency = await f.call("design_from_template", { name: "studio-site", template: "agency" }, "request-agency");
    assert.match(agency.attention, / It is adapted from Start Bootstrap Agency under the MIT licence: keep the --template-notice rule at the top of its css\.$/u);
    assert.match((await f.designs.read("tenant-1", "project-1", "studio-site")).document.css, /^:root \{\n {2}--template-notice: "Adapted from Start Bootstrap Agency /u);
    // A taken name, an unknown template and an unknown theme are refused with how to fix them; nothing is saved.
    const taken = await f.call("design_from_template", { name: "ledger", template: "blog" });
    assert.deepEqual([taken.status, taken.code, taken.statusCode], ["rejected", "DESIGN_REVISION_CONFLICT", 409]);
    assert.match(taken.instruction, /^Designs\/ledger already exists\. Start the template under another name/u);
    const unknown = await f.call("design_from_template", { name: "brochure", template: "brochure" });
    assert.deepEqual([unknown.code, unknown.statusCode], ["DESIGN_TEMPLATE_UNKNOWN", 400]);
    assert.equal(unknown.instruction, `Name a template by the id design_templates lists: ${PROJECT_DESIGN_TEMPLATES.map(({ id }) => id).join(", ")}.`);
    assert.equal((await f.call("design_from_template", { name: "brochure", template: "landing", theme: "no-such-theme" })).code, "DESIGN_THEME_UNKNOWN");
    assert.equal(await f.designs.read("tenant-1", "project-1", "brochure"), undefined);
    assert.equal((await f.designs.read("tenant-1", "project-1", "ledger")).version, 1);
    // The tools' template ids and kinds are the domain's.
    const registered = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => registered.set(name, definition) });
    assert.deepEqual(registered.get("design_from_template").inputSchema.template.options, PROJECT_DESIGN_TEMPLATES.map(({ id }) => id));
    assert.deepEqual(registered.get("design_templates").inputSchema.fits.unwrap().options, [...PROJECT_DESIGN_THEME_FITS]);
    assert.equal(registered.get("design_templates").annotations.readOnlyHint, true);
    assert.deepEqual(Object.keys(registered.get("design_from_template").inputSchema).sort(), ["name", "requestId", "summary", "template", "theme", "title"]);
  });

  await assertContractCase("UI-175/FR-TOOL-001: the Manager repairs tokens and several screens atomically at the exact revision", async () => {
    const f = fixture();
    const read = () => f.designs.read("tenant-1", "project-1", "pond");
    const fix = { name: "pond", expectedRevision: 1, tokens: { colors: { text: "#17212b" } } };
    const created = await f.call("design_write", { name: "pond", expectedRevision: 0, design: { title: "Pond", format: "html", theme: "nord",
      tokens: { colors: { primary: "#315943", text: "#ffffff" }, font: "serif", spacing: 6, radius: 4 },
      css: "p { color: var(--design-text); }", screens: [
        { id: "home", title: "Shore", html: "<p>At rest</p>" }, { id: "play", title: "Feed", html: "<p>Tap once</p>" },
      ] } });
    assert.equal(created.design.revision, 1);
    assert.match(created.attention, /design_screen_edit with expectedRevision 1/u);
    const original = (await read()).document;
    const fixed = await f.call("design_screen_edit", fix, "fix-contrast");
    assert.deepEqual([fixed.status, fixed.design.revision, fixed.edited.tokens], ["recorded", 2, 1]);
    assert.deepEqual((await read()).document, { ...original, tokens: { ...original.tokens, colors: { ...original.tokens.colors, text: "#17212b" } } });
    const edits = [{ old_str: "At rest", new_str: "At the shore" }];
    const home = { screen: "home", edits };
    const batch = { name: "pond", expectedRevision: 2, screens: [home, { screen: "play", edits: [{ old_str: "Tap once", new_str: "Tap to feed" }] }],
      cssEdits: [{ old_str: "--design-text", new_str: "--design-primary" }], tokens: { radius: 0, spacing: 8 } };
    for (const [changes, code] of [
      [{ expectedRevision: 1 }, "DESIGN_REVISION_CONFLICT"],
      [{ tokens: { colors: { text: "red" } } }, "DESIGN_COLOR_INVALID"],
      [{ tokens: { bogus: 4 } }, "DESIGN_TOKENS_INVALID"], [{ tokens: { colors: {} } }, "DESIGN_TOKENS_INVALID"],
      [{ tokens: { radius: null } }, "DESIGN_TOKENS_INVALID"], [{ screens: [] }, "DESIGN_EDIT_INVALID"],
      [{ screen: "home" }, "DESIGN_EDIT_INVALID"], [{ screens: [home, home] }, "DESIGN_EDIT_INVALID"],
      [{ screens: [home, { screen: "play", edits: Array(64).fill(edits[0]) }] }, "DESIGN_EDIT_INVALID"],
      [{ screens: [home, { screen: "elsewhere", edits }] }, "DESIGN_SCREEN_UNKNOWN"],
      [{ screens: [home, { screen: "play", edits }] }, "DESIGN_EDIT_NOT_FOUND"],
      [{ screens: [home, { screen: "play", edits: [{ old_str: "Tap once", new_str: "<script>bad()</script>" }] }] }, "DESIGN_HTML_INVALID"],
    ]) {
      const rejected = await f.call("design_screen_edit", { ...batch, ...changes });
      assert.equal(rejected.code, code, JSON.stringify(rejected));
    }
    for (const change of [{ tokens: fix.tokens }, { screens: [home] }, { ...home, expectedRevision: 0 }]) {
      assert.equal((await f.call("design_screen_edit", { name: "pond", ...change })).code, "DESIGN_REVISION_INVALID");
    }
    assert.equal((await read()).version, 2, "every rejected batch left both screens, CSS and tokens untouched");
    const changed = await f.call("design_screen_edit", batch, "two-screens");
    assert.deepEqual([changed.design.revision, changed.edited], [3, { edits: 2, screens: 2, cssEdits: 1, pictures: 0, tokens: 2 }]);
    assert.deepEqual(await f.call("design_screen_edit", fix, "fix-contrast"), fixed, "the first receipt still replays at a later revision");
    assert.deepEqual(await f.call("design_screen_edit", batch, "two-screens"), changed);
    assert.equal((await f.call("design_screen_edit", { ...home, name: "pond", expectedRevision: 2 })).code, "DESIGN_REVISION_CONFLICT");
    const final = await read();
    assert.equal(final.version, 3);
    assert.deepEqual(final.document.screens.map(screen => screen.html), ["<p>At the shore</p>", "<p>Tap to feed</p>"]);
    assert.equal(final.document.css, "p { color: var(--design-primary); }");
    assert.deepEqual([final.document.tokens.radius, final.document.tokens.spacing, final.document.tokens.colors.text], [0, 8, "#17212b"]);
    await assert.rejects(f.designs.editScreen({ ...fix, expectedRevision: 3, idempotencyKey: "sub-token" },
      { ...humanAuthority, actor: { kind: "agent", id: "worker.sub-1" }, subagent: true }), /DESIGN_ACTOR_INVALID/u);
  });

  await assertContractCase("ADR-487/ADR-488/UI-175/FR-TOOL-001: the Agent changes part of an HTML screen with exact edits on the latest revision, fills picture slots, and a template's start lists its slots", async () => {
    const f = fixture();
    const started = await f.call("design_from_template", { name: "desk", template: "support-inbox" });
    assert.deepEqual(started.pictures.map(({ screen, slots }) => [screen, slots.length]), [["inbox", 1], ["ticket", 2]]);
    assert.deepEqual(started.pictures[1].slots, [{ slot: "picture-1", label: "Portrait of the signed-in support agent", ratio: "1:1" },
      { slot: "picture-2", label: "Priya Natarajan", ratio: "1:1" }]);
    assert.match(started.attention, /Its 3 picture slots \(pictures\) hold placeholders or drawings: for real pictures, file one design Task with artifactPolicy projectOutput citing Designs\/desk, whose subagent makes each with generate_image at the slot's ratio, fills the slot with design_screen_edit pictures as deliverable:<its Task id>\/<path>, and delivers the files\./u);
    assert.match(started.attention, /changed with design_screen_edit or written with design_screen_write/u);
    // ADR-489: the shop's drawn prints are a slot too; a template without pictures lists none.
    const store = await f.call("design_from_template", { name: "store", template: "shop" });
    assert.deepEqual(store.pictures.map(({ screen, slots }) => [screen, slots.map(({ slot, ratio }) => `${slot} ${ratio}`)]),
      [["catalog", ["prints 4:3"]], ["product", ["prints 4:3"]], ["cart", ["prints 4:3"]]]);
    const plain = await f.call("design_from_template", { name: "ledger", template: "dashboard" });
    assert.equal(plain.pictures, undefined, "a template without slots lists none");
    assert.doesNotMatch(plain.attention, /picture slot/u);
    // The outline names each screen's open slots, with what each shows and its shape.
    assert.match((await f.call("design_read", { name: "desk" })).outline,
      /Screen ticket: "Ticket" \(desktop\), [^\n]* Picture slots to fill: picture-1 "Portrait of the signed-in support agent" 1:1, picture-2 "Priya Natarajan" 1:1\./u);

    // A subagent changes the heading while the Agent works from its earlier read: the Agent's edit elsewhere still applies.
    const subagent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "worker.sub-1" }, correlationId: "sub", classification: ["internal"], subagent: true };
    await f.designs.editScreen({ name: "store", screen: "catalog", edits: [{ old_str: "<h1>Relief Studies.</h1>", new_str: "<h1>Relief Studies, second state.</h1>" }],
      idempotencyKey: "sub-edit-1" }, subagent);
    const edited = await f.call("design_screen_edit", { name: "store", screen: "catalog",
      edits: [{ old_str: "One block, two impressions.", new_str: "One block, three impressions." }],
      cssEdits: [{ old_str: ".plate-label { color: var(--design-muted); }", new_str: ".plate-label { color: var(--design-primary); }" }] }, "request-edit");
    assert.deepEqual([edited.status, edited.edited, edited.design.revision, edited.design.savedBy], ["recorded", { screen: "catalog", edits: 1, cssEdits: 1, pictures: 0 }, 3, "agent"]);
    // ADR-494: a screenshot only when the edit moved the layout.
    assert.match(edited.next, /^If its layout changed, check it with design_screenshot\. To change it again, edit the text as it now stands with design_screen_edit\.$/u);
    const saved = (await f.designs.read("tenant-1", "project-1", "store")).document;
    assert.ok(saved.screens[0].html.includes("One block, three impressions.") && saved.screens[0].html.includes("Relief Studies, second state."), "both changes stay");
    assert.ok(saved.css.includes(".plate-label { color: var(--design-primary); }"));
    // The same request again is the same result; text that changed since it was read is refused with how to recover, and nothing is saved.
    assert.deepEqual(await f.call("design_screen_edit", { name: "store", screen: "catalog",
      edits: [{ old_str: "One block, two impressions.", new_str: "One block, three impressions." }],
      cssEdits: [{ old_str: ".plate-label { color: var(--design-muted); }", new_str: ".plate-label { color: var(--design-primary); }" }] }, "request-edit"), edited);
    const stale = await f.call("design_screen_edit", { name: "store", screen: "catalog", edits: [{ old_str: "<h1>Relief Studies.</h1>", new_str: "<h1>Relief.</h1>" }] });
    assert.deepEqual([stale.status, stale.code, stale.statusCode], ["rejected", "DESIGN_EDIT_NOT_FOUND", 409]);
    assert.equal(stale.instruction, "edits[0].old_str: not in screen catalog as it now stands. Nothing was saved: read that screen again with design_read, naming it, "
      + "and copy old_str exactly as it is there, or the stylesheet for cssEdits.");
    const twice = await f.call("design_screen_edit", { name: "store", screen: "catalog", edits: [{ old_str: "plate-label", new_str: "edition-label" }] });
    assert.deepEqual([twice.code, twice.statusCode], ["DESIGN_EDIT_AMBIGUOUS", 400]);
    assert.match(twice.instruction, /^edits\[0\]\.old_str: occurs \d+ times in screen catalog\. Nothing was saved: include more of the text around it so old_str occurs once\.$/u);
    assert.equal((await f.designs.read("tenant-1", "project-1", "store")).version, 3);

    // A picture fills its slot and the reply names the slots still open on that screen.
    const portrait = "deliverable:task-9/generated-images/image-1.png";
    const filled = await f.call("design_screen_edit", { name: "desk", screen: "ticket", pictures: [{ slot: "picture-1", picture: portrait }] });
    assert.deepEqual([filled.edited.pictures, filled.openSlots], [1, ["picture-2"]]);
    assert.match(filled.next, /a picture named deliverable:<task>\/<path> shows once that Task delivers it\.$/u);
    assert.match((await f.call("design_read", { name: "desk" })).outline,
      /Screen ticket: "Ticket" \(desktop\), [^\n]* Picture slots to fill: picture-2 "Priya Natarajan" 1:1\. 1 picture slot filled\./u);
    const nowhere = await f.call("design_screen_edit", { name: "desk", screen: "ticket", pictures: [{ slot: "poster", picture: portrait }] });
    assert.deepEqual([nowhere.code, nowhere.statusCode], ["DESIGN_PICTURE_SLOT_NOT_FOUND", 400]);
    assert.equal(nowhere.instruction, "pictures[0].slot: screen ticket has no slot poster; its slots are picture-1, picture-2. Nothing was saved. "
      + "A picture slot is an element with data-picture=\"<id>\"; read the screen with design_read to see them.");
    // A block design takes whole screens; the human session reads designs and changes none.
    await f.call("design_write", { name: "blocks", expectedRevision: 0, design: { title: "Blocks", tokens: {}, screens: [{ id: "home", title: "Home", content: [] }] } });
    const style = await f.call("design_screen_edit", { name: "blocks", expectedRevision: 1, tokens: { colors: { text: "#123456" } } });
    assert.equal(style.design.revision, 2, "block designs share the same tokens");
    const blocks = await f.call("design_screen_edit", { name: "blocks", screen: "home", edits: [{ old_str: "a", new_str: "b" }] });
    assert.deepEqual([blocks.code, blocks.statusCode], ["DESIGN_EDIT_HTML_ONLY", 400]);
    await assert.rejects(f.humanCall("design_screen_edit", { name: "store", screen: "catalog", edits: [{ old_str: "Coffee", new_str: "Tea" }] }),
      { orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED", statusCode: 403 });
    // The tool takes the edit's fields and, like every change, a requestId; the guidance names it.
    const registered = new Map();
    registerManagerCommandTools({ registerTool: (name, definition) => registered.set(name, definition) });
    const schema = registered.get("design_screen_edit").inputSchema;
    assert.deepEqual(Object.keys(schema).sort(), ["cssEdits", "edits", "expectedRevision", "name", "pictures", "requestId", "screen", "screens", "tokens"]);
    assert.equal(schema.tokens.safeParse({ colors: { text: "#17212b" } }).success, true);
    assert.equal(schema.tokens.safeParse({ colors: { typo: "#17212b" } }).success, false);
    assert.equal(schema.tokens.safeParse({ typo: 1 }).success, false);
    assert.match(MANAGER_DESIGN_GUIDANCE, /A placeholder or drawing marked data-picture is a picture slot, which the outline lists with what it shows and its ratio; design_screen_edit's pictures fills one\. Change words, links or one rule with design_screen_edit's exact replacements instead of resending a screen\./u);
  });

}
