/** Checks design persistence (ADR-360): expected revisions, the human's and the Agent's saves, exact replay, history, removal, the project limit and tenant scope. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectDesignService, consultantTaskContextSection, projectDesignOutline, projectDesignSummary, projectDesignThemesView, projectDesignView,
  taskProjectDesignContext } from "../../../dist/application/index.js";
import { PROJECT_DESIGN_LIMITS, ProjectDesignError, latestProjectDesigns, parseProjectDesignDocument, projectDesignAggregateId, projectDesignTheme } from "../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectDesignFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection. */
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ProjectDesignError && error.code === code, code);
}

/** Verifies the service and the design's views over the conformance event store. */
export async function verifyContract() {
  const designs = new FakeProjectDesignFactory();
  const agent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "agent:lead" },
    correlationId: "correlation:design", classification: ["internal"] };
  const human = { ...agent, actor: { kind: "human", id: "human:owner" } };

  /** A service over a fresh store with a minute-stepping clock, listing from the project feed. */
  function fixture(events = new FakeEventStore()) {
    let minute = 0;
    let eventId = 0;
    return {
      events,
      service: new ProjectDesignService({
        events,
        clock: { now: () => `2026-10-06T10:${String(minute++).padStart(2, "0")}:00.000Z` },
        eventIds: { nextId: () => `event:design:${eventId += 1}` },
        digest: (value) => createHash("sha256").update(value).digest("hex"),
        list: async (tenantId, projectId) => latestProjectDesigns((await events.readProjectFeed({ tenantId, projectId, limit: 1000 })).events, projectId),
      }),
    };
  }
  const document = (value) => parseProjectDesignDocument(value);

  await assertContractCase("ADR-474/UI-175: independent UI Tasks and retries read the current scoped visual direction and keep implicit designs read-only", async () => {
    const { service } = fixture();
    const other = { ...human, projectId: "project-2" };
    const task = { scope: { tenantId: agent.tenantId, projectId: agent.projectId, workKind: "implementation" },
      workItemId: "first", executionContract: { designSkill: "frontend-design" } };
    const revised = { summary: "Calm editorial layout with copper accents.", tokens: { font: "serif", colors: { primary: "#b35b2a" } } };
    const save = (name, expectedRevision, direction, authority = human) => service.save({ name, expectedRevision,
      document: document({ ...designs.signIn(), ...direction }), idempotencyKey: `save-${authority.projectId}-${name}-${expectedRevision}` }, authority);
    const snapshot = async () => [...await service.list(agent.tenantId, agent.projectId), ...await service.list(other.tenantId, other.projectId)];
    await save("store", 0, { summary: "A different project's style." }, other);
    assert.deepEqual(taskProjectDesignContext(task, await snapshot(), []), {});
    await save("store", 0, { summary: "Bold typography on a warm background." }, agent);
    const first = taskProjectDesignContext(task, await snapshot(), []);
    assert.deepEqual(Object.keys(first), ["visualDirection"]);
    assert.equal(first.visualDirection.cite, "Designs/store");
    assert.equal(first.visualDirection.revision, 1);
    assert.equal(first.visualDirection.summary, "Bold typography on a warm background.");
    const digest = value => createHash("sha256").update(value).digest("hex");
    const project = consultantTaskContextSection({ task: { ...task, ...first } }, { section: "project" }, digest);
    assert.deepEqual(project.value, { visualDirection: first.visualDirection });
    await save("store", 1, revised);
    const current = await snapshot();
    for (const assigned of [{ ...task, ...first }, { ...task, workItemId: "second" }]) {
      const { visualDirection, designs: assignedScreens } = taskProjectDesignContext(assigned, current, []);
      assert.equal(assignedScreens, undefined);
      assert.deepEqual([visualDirection.revision, visualDirection.summary, visualDirection.tokens.font, visualDirection.tokens.colors.primary],
        [2, revised.summary, "serif", "#b35b2a"]);
    }
    assert.deepEqual(taskProjectDesignContext({ ...task, executionContract: { action: "work" } }, current, []), {});
    assert.deepEqual(taskProjectDesignContext({ ...task, scope: { ...task.scope, tenantId: "elsewhere" } }, current, []), {});
    for (const reference of ["Designs/missing", "Designs/Store", "Designs/storeFront", "Designs/store_backup", "Designs/store/theme"]) {
      assert.deepEqual(taskProjectDesignContext(task, current, [reference]), {}, reference);
    }
    await save("admin", 0, { summary: "Dense operations dashboard." });
    const choices = await snapshot();
    assert.deepEqual(taskProjectDesignContext(task, choices, []), {});
    const explicit = taskProjectDesignContext(task, choices, ["Follow Designs/store.json."]);
    assert.deepEqual([explicit.visualDirection.cite, explicit.visualDirection.revision, explicit.designs[0].revision], ["Designs/store", 2, 2]);
    const multiple = taskProjectDesignContext(task, choices, ["Use Designs/store and Designs/admin."]);
    assert.equal(multiple.visualDirection, undefined);
    assert.deepEqual(multiple.designs.map(({ cite }) => cite), ["Designs/store", "Designs/admin"]);
    await service.remove({ name: "store", expectedRevision: 2, idempotencyKey: "remove-store" }, human);
    assert.deepEqual(taskProjectDesignContext({ ...task, ...explicit }, await snapshot(), ["Build Designs/store"]), {});
  });

  await assertContractCase("A native design check is bound only to the current saved screens by this attempt", async () => {
    const { service } = fixture();
    const writer = { ...agent, actor: { kind: "agent", id: "designer.sub-1a2b", agentAttemptId: "attempt:sub" }, subagent: true };
    const save = (revision, doc = designs.checkout(), authority = writer) => service.save({ name: "checkout", expectedRevision: revision,
      document: document(doc), idempotencyKey: "save-native-" + revision }, authority);
    const details = "Designs/checkout revision 1: cart, pay and done screens show totals and receipt.";
    const check = { name: "Saved design and interaction specification", outcome: "passed", required: true,
      files: [], referenceId: "owner-check:one", details };
    const report = { source: "taskOwner", taskId: "task:design", attemptId: writer.actor.agentAttemptId, files: [], checks: [check] };
    const bind = (input = report, project = writer.projectId, id = writer.actor.id) =>
      service.bindAttemptChecks(writer.tenantId, project, id, input);
    assert.match((await bind()).gap, /Native design evidence/u);
    await save(0);
    const unrelated = { ...report, attemptId: "attempt:later", checks: [{ ...check, details: "A separate planning discussion." }] };
    assert.deepEqual(await bind(unrelated), { report: unrelated });
    const result = await bind();
    assert.equal(result.gap, undefined);
    const proof = result.report.checks[0].referenceId;
    assert.match(proof, /^design:v1:checkout:1:[a-f0-9]{64}$/u);
    assert.deepEqual(await bind(), result);
    assert.equal(report.checks[0].referenceId, "owner-check:one");
    assert.notEqual((await bind({ ...report, taskId: "task:other" })).report.checks[0].referenceId, proof);
    assert.notEqual((await bind({ ...report, checks: [{ ...check, details: details + " Inspected." }] })).report.checks[0].referenceId, proof);
    for (const pending of [bind(report, "project-2"), bind(report, writer.projectId, "other"),
      bind({ ...report, checks: [{ ...check, name: "visual-motion" }] }),
      bind({ ...report, reportOnly: true, checks: [check, { ...check, name: "Tool availability" }] }),
      bind({ ...report, reportOnly: true, checks: [check, { ...check, kind: "browser" }] }),
      bind({ ...report, checks: [{ ...check, name: "creative-3d" }] }),
      bind({ ...report, attemptId: "attempt:other" }), bind({ ...report, checks: [{ ...check, kind: "browser" }] }),
      bind({ ...report, checks: [{ ...check, details: "Designs/checkout revision 1: unknown" }] }),
      bind({ ...report, checks: [check, { ...check, details: "Looks good." }] })]) {
      assert.match((await pending).gap, /same Task/u);
    }
    const withFile = { ...report, files: [{ path: "design.md" }] };
    assert.equal((await bind(withFile)).report, withFile);
    await save(1);
    assert.match((await bind()).gap, /Native design evidence/u);
    await save(2, designs.checkout({ screens: [{ id: "cart", title: "Cart", content: [] }] }));
    assert.match((await bind({ ...report, checks: [{ ...check, details: "Designs/checkout revision 3 cart" }] })).gap, /Native design evidence/u);
    await save(3, designs.checkout(), human);
    assert.match((await bind({ ...report, checks: [{ ...check, details: "Designs/checkout revision 4 cart" }] })).gap, /Native design evidence/u);
  });

  await assertContractCase("ADR-389/UI-175: a screen written alone merges again when another save lands between its read and its append, and a subagent's save names it", async () => {
    const { service, events } = fixture();
    await service.save({ name: "checkout", expectedRevision: 0, document: document(designs.checkout()), idempotencyKey: "save-1" }, agent);
    const subagent = { ...agent, actor: { kind: "agent", id: "designer.sub-1a2b", agentAttemptId: "attempt:sub" }, subagent: true };
    // Another writer's save lands once, right before this write's first append, so the first append is stale.
    const append = events.append.bind(events);
    let raced = false;
    events.append = async (request) => {
      if (!raced && request.idempotencyKey === "screen-cart") {
        raced = true;
        const latest = await service.read("tenant-1", "project-1", "checkout");
        await service.save({ name: "checkout", expectedRevision: latest.version,
          document: document({ ...latest.document, screens: latest.document.screens.map((screen) => screen.id === "done" ? { ...screen, title: "All done" } : screen) }),
          idempotencyKey: "save-race" }, human);
      }
      return append(request);
    };
    const written = await service.saveScreen({ name: "checkout", baseRevision: 1, idempotencyKey: "screen-cart",
      screen: { id: "cart", title: "Basket", device: "phone", content: [] } }, subagent);
    assert.deepEqual([raced, written.status, written.state.version, written.state.savedBy], [true, "appended", 3, { kind: "subagent", id: "designer.sub-1a2b" }]);
    assert.deepEqual(written.state.document.screens.map(({ id, title }) => [id, title]), [["cart", "Basket"], ["pay", "Pay"], ["done", "All done"]]);
    // The view names the subagent; the history lists its revision.
    assert.deepEqual([projectDesignView(written.state).savedBy, projectDesignView(written.state).savedByAgent], ["subagent", "designer.sub-1a2b"]);
    assert.deepEqual((await service.history("tenant-1", "project-1", "checkout")).map(({ revision, savedBy }) => [revision, savedBy]),
      [[3, "subagent"], [2, "human"], [1, "agent"]]);
    // The same request again is its committed result; a removed or missing design and a revision ahead of the design are refused.
    events.append = append;
    assert.deepEqual(await service.saveScreen({ name: "checkout", baseRevision: 1, idempotencyKey: "screen-cart",
      screen: { id: "cart", title: "Basket", device: "phone", content: [] } }, subagent), { ...written, status: "deduplicated" });
    await rejects(service.saveScreen({ name: "missing", baseRevision: 1, idempotencyKey: "screen-missing", screen: { id: "a", title: "A", content: [] } }, subagent),
      "DESIGN_NOT_FOUND");
    await rejects(service.saveScreen({ name: "checkout", baseRevision: 4, idempotencyKey: "screen-ahead", screen: { id: "a", title: "A", content: [] } }, subagent),
      "DESIGN_REVISION_INVALID");
    await rejects(service.saveScreen({ name: "checkout", baseRevision: 0, idempotencyKey: "screen-zero", screen: { id: "a", title: "A", content: [] } }, subagent),
      "DESIGN_REVISION_INVALID");
  });

  await assertContractCase("UI-175: the Agent's first save creates a design; the human's save is the next revision; each needs the current revision", async () => {
    const { service } = fixture();
    assert.equal(await service.read("tenant-1", "project-1", "emberfall"), undefined);
    const created = await service.save({ name: "emberfall", expectedRevision: 0, document: document(designs.gameScreens()), idempotencyKey: "save-1" }, agent);
    assert.deepEqual([created.status, created.action, created.state.version, created.state.aggregateId, created.state.savedBy],
      ["appended", "saved", 1, projectDesignAggregateId("project-1", "emberfall"), { kind: "agent", id: "agent:lead" }]);
    await rejects(service.save({ name: "emberfall", expectedRevision: 0, document: document(designs.signIn()), idempotencyKey: "save-2" }, human),
      "DESIGN_REVISION_CONFLICT");
    const edited = await service.save({ name: "emberfall", expectedRevision: 1, document: document(designs.gameScreens({ title: "Emberfall, v2" })),
      idempotencyKey: "save-2" }, human);
    assert.deepEqual([edited.state.version, edited.state.savedBy], [2, { kind: "human", id: "human:owner" }]);
    assert.deepEqual(await service.read("tenant-1", "project-1", "emberfall"), edited.state);
    // Earlier revisions stay readable.
    assert.equal((await service.read("tenant-1", "project-1", "emberfall", 1)).document.title, "Emberfall screens");
    assert.equal(await service.read("tenant-1", "project-1", "emberfall", 9), undefined);
    await rejects(service.read("tenant-1", "project-1", "emberfall", 0), "DESIGN_REVISION_INVALID");
    await service.save({ name: "sign-in", expectedRevision: 0, document: document(designs.signIn()), idempotencyKey: "save-3" }, human);
    assert.deepEqual((await service.list("tenant-1", "project-1")).map(({ name }) => name), ["sign-in", "emberfall"]);
    assert.deepEqual(await service.list("tenant-1", "project-2"), []);
    assert.equal(await service.read("tenant-2", "project-1", "sign-in"), undefined);
  });

  await assertContractCase("UI-175/NFR-REL-001: a retried command returns its committed result, and a reused key with other content conflicts", async () => {
    const { service } = fixture();
    const command = { name: "emberfall", expectedRevision: 0, document: document(designs.gameScreens()), idempotencyKey: "save-1" };
    const first = await service.save(command, agent);
    await service.save({ ...command, expectedRevision: 1, document: document(designs.signIn()), idempotencyKey: "save-2" }, agent);
    const replay = await service.save(command, agent);
    assert.equal(replay.status, "deduplicated");
    assert.deepEqual(replay.state, first.state);
    await rejects(service.save({ ...command, document: document(designs.settings()) }, agent), "DESIGN_IDEMPOTENCY_CONFLICT");
  });

  await assertContractCase("UI-175: removal needs the current revision, a removed design is made again from revision 0, and history skips removals", async () => {
    const { service } = fixture();
    assert.deepEqual(await service.history("tenant-1", "project-1", "scratch"), []);
    await service.save({ name: "scratch", expectedRevision: 0, document: document(designs.settings()), idempotencyKey: "save-1" }, agent);
    await service.save({ name: "scratch", expectedRevision: 1, document: document(designs.settings({ title: "Settings, tidied" })), idempotencyKey: "save-2" }, human);
    await rejects(service.remove({ name: "scratch", expectedRevision: 1, idempotencyKey: "remove-1" }, human), "DESIGN_REVISION_CONFLICT");
    await rejects(service.remove({ name: "missing", expectedRevision: 0, idempotencyKey: "remove-0" }, human), "DESIGN_NOT_FOUND");
    const removed = await service.remove({ name: "scratch", expectedRevision: 2, idempotencyKey: "remove-1" }, agent);
    assert.deepEqual([removed.action, removed.state.version, removed.state.document], ["removed", 3, undefined]);
    assert.equal(await service.read("tenant-1", "project-1", "scratch"), undefined);
    assert.equal(await service.read("tenant-1", "project-1", "scratch", 3), undefined);
    assert.deepEqual(await service.list("tenant-1", "project-1"), []);
    assert.equal((await service.remove({ name: "scratch", expectedRevision: 2, idempotencyKey: "remove-1" }, agent)).status, "deduplicated");
    await rejects(service.save({ name: "scratch", expectedRevision: 3, document: document(designs.signIn()), idempotencyKey: "save-3" }, agent),
      "DESIGN_REVISION_CONFLICT");
    const again = await service.save({ name: "scratch", expectedRevision: 0, document: document(designs.signIn()), idempotencyKey: "save-3" }, agent);
    assert.deepEqual([again.state.version, again.state.createdAt], [4, "2026-10-06T10:03:00.000Z"]);
    assert.deepEqual(await service.history("tenant-1", "project-1", "scratch"), [
      { revision: 4, title: "Sign in", savedAt: "2026-10-06T10:03:00.000Z", savedBy: "agent" },
      { revision: 2, title: "Settings, tidied", savedAt: "2026-10-06T10:01:00.000Z", savedBy: "human" },
      { revision: 1, title: "Settings", savedAt: "2026-10-06T10:00:00.000Z", savedBy: "agent" },
    ]);
    assert.deepEqual(await service.history("tenant-2", "project-1", "scratch"), []);
    // ADR-360 step 4: every recorded state, the removal too, in revision order, so a phase review finds the design as it stood.
    const states = await service.states("tenant-1", "project-1", "scratch");
    assert.deepEqual(states.map(({ version, document: saved }) => [version, saved?.title]),
      [[1, "Settings"], [2, "Settings, tidied"], [3, undefined], [4, "Sign in"]]);
    assert.deepEqual(states.map(({ savedAt }) => savedAt), [...states.map(({ savedAt }) => savedAt)].sort());
    assert.deepEqual(await service.states("tenant-2", "project-1", "scratch"), []);
  });

  await assertContractCase("UI-175: a project holds at most 50 designs; replacing one does not count; only the human and the Agent design", async () => {
    const { service } = fixture();
    for (let index = 0; index < PROJECT_DESIGN_LIMITS.designs; index += 1) {
      await service.save({ name: `d-${index}`, expectedRevision: 0, document: document(designs.signIn()), idempotencyKey: `save-${index}` }, agent);
    }
    await rejects(service.save({ name: "one-more", expectedRevision: 0, document: document(designs.signIn()), idempotencyKey: "save-more" }, agent),
      "DESIGN_LIMIT_REACHED");
    assert.equal((await service.save({ name: "d-0", expectedRevision: 1, document: document(designs.settings()), idempotencyKey: "save-again" }, human))
      .state.version, 2);
    await rejects(service.save({ name: "d-1", expectedRevision: 1, document: document(designs.settings()), idempotencyKey: "save-x" },
      { ...agent, actor: { kind: "system", id: "orchestra" } }), "DESIGN_ACTOR_INVALID");
  });

  await assertContractCase("UI-175: the view, the list entry and the outline in words say what the design says", async () => {
    const { service } = fixture();
    const saved = await service.save({ name: "emberfall", expectedRevision: 0, document: document(designs.gameScreens()), idempotencyKey: "save-1" }, agent);
    const view = projectDesignView(saved.state);
    assert.deepEqual(Object.keys(view), ["name", "revision", "title", "summary", "tokens", "screens", "savedAt", "savedBy"]);
    assert.deepEqual([view.name, view.revision, view.savedBy, view.screens.length], ["emberfall", 1, "agent", 2]);
    assert.deepEqual(projectDesignSummary(saved.state), { name: "emberfall", title: "Emberfall screens", screens: 2, revision: 1,
      savedAt: "2026-10-06T10:00:00.000Z", savedBy: "agent" });
    assert.equal(projectDesignOutline(view), [
      'Designs/emberfall, revision 1: "Emberfall screens", saved by the Agent. The title screen and the in-game HUD.',
      "Tokens: primary #f97316, background #0b1020, surface #151b2e, text #f8fafc, muted #94a3b8, accent #f59e0b, danger #dc2626; font rounded; corner radius 12px; spacing unit 8px. For code, as one token file: design_read with tokens: true.",
      'Screen title: "Title screen" (desktop)',
      "- Stack title-stack (gap 4, padding 12, align center)",
      '  - Heading game-name: "Emberfall" (align center, color primary)',
      '  - Text tagline: "A cozy dungeon for short evenings." (color muted, align center)',
      '  - Button play: "Play" (size large)',
      '  - Button settings: "Settings" (variant quiet)',
      'Screen hud: "In-game HUD" (desktop)',
      "- Stack hud-bar (direction row, padding 3, justify between, background surface)",
      '  - Stat score: "Score" (value 1,200)',
      '  - Progress health: "Health" (value 72, color danger)',
      '  - Badge floor: "Floor 3" (tone info)',
      '- Image map: "The dungeon floor, seen from above"',
      "Left-out properties have their defaults; gaps, padding and sizes count the spacing unit, and colors name the tokens.",
    ].join("\n"));
    // Lists, switches, a phone or tablet, and paragraphs read in words too.
    const settings = await service.save({ name: "settings", expectedRevision: 0, document: document(designs.settings()), idempotencyKey: "save-2" }, human);
    const lines = projectDesignOutline(projectDesignView(settings.state)).split("\n");
    assert.equal(lines[0], 'Designs/settings, revision 1: "Settings", saved by the human.');
    assert.deepEqual(lines.slice(2, 11), [
      'Screen settings: "Settings" (tablet)',
      "- Tabs sections (items: General | Sound | Account, active Sound)",
      "- Grid cards (gap 3)",
      "  - Card volume",
      '    - Select quality: "Quality" (options: Low | High, value High)',
      '    - Toggle music: "Music" (on)',
      "  - Card devices (background background)",
      "    - List outputs (items: Speakers — Built in | Headphones, no dividers)",
      "- Divider rule",
    ]);
    assert.equal(lines[12], '- Text note: "Changes apply at once. / Some need a restart." (size small, weight medium)');
  });

  await assertContractCase("ADR-484/UI-175: a theme applies as the next revision at the current revision, keeps the screens, replays exactly, and a save newly names only catalog themes", async () => {
    const { service } = fixture();
    await rejects(service.writeTheme({ name: "ledger", expectedRevision: 1, theme: "nord", idempotencyKey: "theme-missing" }, human), "DESIGN_NOT_FOUND");
    const created = await service.save({ name: "ledger", expectedRevision: 0, document: document({ ...designs.signIn(), theme: "nord",
      themeSuggestions: [{ theme: "nord", reason: "Calm for long sessions." }, { theme: "corporate", reason: "Familiar to finance teams." }] }),
    idempotencyKey: "theme-create" }, agent);
    assert.deepEqual([created.state.version, created.state.document.theme, created.state.document.tokens], [1, "nord", projectDesignTheme("nord").tokens]);
    const command = { name: "ledger", expectedRevision: 1, theme: "corporate", idempotencyKey: "theme-pick" };
    const picked = await service.writeTheme(command, human);
    assert.deepEqual([picked.status, picked.state.version, picked.state.savedBy.kind, picked.state.document.theme], ["appended", 2, "human", "corporate"]);
    assert.deepEqual(picked.state.document.tokens, projectDesignTheme("corporate").tokens);
    // Only the look changed: the screens, title and suggestions stay.
    const { tokens: _before, theme: _was, ...rest } = created.state.document;
    const { tokens: _after, theme: _now, ...kept } = picked.state.document;
    assert.deepEqual(kept, rest);
    assert.equal((await service.writeTheme(command, human)).status, "deduplicated");
    await rejects(service.writeTheme({ ...command, theme: "dim" }, human), "DESIGN_IDEMPOTENCY_CONFLICT");
    await rejects(service.writeTheme({ ...command, idempotencyKey: "theme-stale" }, human), "DESIGN_REVISION_CONFLICT");
    await rejects(service.writeTheme({ name: "ledger", expectedRevision: 2, theme: "no-such-theme", idempotencyKey: "theme-unknown" }, human), "DESIGN_THEME_UNKNOWN");
    await rejects(service.writeTheme({ name: "ledger", expectedRevision: 2, idempotencyKey: "theme-nothing" }, human), "DESIGN_THEME_INVALID");
    // The Agent replaces the suggestions without touching the look.
    const suggested = await service.writeTheme({ name: "ledger", expectedRevision: 2, suggestions: [{ theme: "dim", reason: "Softer at night." }],
      idempotencyKey: "theme-suggest" }, agent);
    assert.deepEqual([suggested.state.document.theme, suggested.state.document.themeSuggestions], ["corporate", [{ theme: "dim", reason: "Softer at night." }]]);
    // A whole-design save naming a theme the catalog does not list is refused.
    await rejects(service.save({ name: "ledger", expectedRevision: 3, document: document({ ...designs.signIn(), tokens: {}, theme: "no-such-theme" }),
      idempotencyKey: "theme-save-unknown" }, agent), "DESIGN_THEME_UNKNOWN");
    // Design mode's Themes: the suggestions with the catalog themes they name, the theme it started from, and the filtered catalog.
    const view = projectDesignThemesView(suggested.state, { mode: "dark", fits: "dashboards" });
    assert.deepEqual([view.design, view.revision, view.theme.id, view.theme.name, view.suggestions.map(({ theme, reason }) => [theme.id, reason])],
      ["ledger", 3, "corporate", "Corporate", [["dim", "Softer at night."]]]);
    assert.ok(view.themes.length > 0 && view.themes.every(({ mode, fits }) => mode === "dark" && fits.includes("dashboards")));
    assert.equal("upstream" in view.themes[0], false);
    assert.deepEqual(view.sources, ["daisyUI 5.8.3 (MIT)", "tweakcn a3b47b37cba9 (Apache-2.0)"]);
  });
}
