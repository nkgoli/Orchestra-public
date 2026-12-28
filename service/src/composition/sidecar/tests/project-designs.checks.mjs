// ADR-360/UI-175: a design the Agent makes reaches the cockpit and Design mode, the human's save is its next revision without waking the Agent, a subagent reads it and (ADR-389) designs a screen of it through its own bridge but never through the Agent's commands, and the human removes it; a message from Design mode names the design in view (step 2); a phase review keeps the revision its phase was submitted with (step 4). ADR-366: the human and every agent see its screens as drawn images, and agents get links for their own browsers. ADR-389 stage B: its images are the project's own pictures.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCockpitProjection } from "@orchestra/schemas/wire";
import { parseProjectDesignTemplatesView, parseProjectDesignThemesView, parseProjectDesignView } from "@orchestra/schemas/wire/design";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { FAKE_GENERATED_PNG, FakeDesignScreenRenderer, FakeDesignViewGrants, FakeOpenRouterImages, FakeProjectDesignFactory, FakeProjectOutputCustody,
  FakeProjectPlanFactory, FakeProviderAuthDriverRegistry, FakeProviderModelBrowser, fakeDesignScreenPng } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify the composed design path from the Agent's tool to Design mode and a subagent's read. */
async function verifyDesignPath() {
  await assertContractCase("UI-175/FR-TOOL-001/UI-157/ADR-389: the Agent's design reaches Design mode, the human saves the next revision, a subagent reads it and designs a screen of it", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-designs-"));
    let context;
    let decisions = 0;
    // What the Task's subagent saw through its own bridge session.
    const subagent = Promise.withResolvers();
    void subagent.promise.catch(() => undefined);
    // ADR-366: screens drawn by a scripted renderer, and design links granted without a socket.
    const designRenderer = new FakeDesignScreenRenderer();
    const designViews = new FakeDesignViewGrants();
    const runtime = await startSidecar({ dataRoot: root, designRender: { renderer: designRenderer, views: designViews }, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async () => { decisions += 1; return { kind: "conversation", reply: "Designed." }; } },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async ({ taskContext, assignment }) => {
          const session = await input.agentBridge.provision({ task: taskContext,
            resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
              acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
            agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
          try {
            const post = (path, body) => fetch(new URL(path, input.agentBridgeEndpoint()), { method: "POST",
              headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
            const listed = await post("/agent/v1/designs/list", {});
            const read = await post("/agent/v1/designs/read", { name: "emberfall" });
            // ADR-476: the subagent that builds the design reads its look as one token file.
            const tokenFile = await post("/agent/v1/designs/read", { name: "emberfall", tokens: true });
            // The Agent's own commands stay its own: the subagent's credential reaches no manager write.
            const write = await post("/agent/v1/manager/design_write", { requestId: "subagent:write",
              arguments: { name: "emberfall", expectedRevision: 2, design: new FakeProjectDesignFactory().signIn() } });
            // ADR-389: the subagent designs a screen through its own bridge, linking ahead to a screen not designed yet; a refused screen says what to fix.
            // ADR-490: words in the background's own colour cannot read on it, which the reply says too.
            const screen = await post("/agent/v1/designs/screen", { name: "emberfall", baseRevision: 2, idempotencyKey: "subagent:credits",
              screen: { id: "credits", title: "Credits", content: [{ type: "Link", props: { id: "back", text: "Back", goesTo: "title" } },
                { type: "Link", props: { id: "more", text: "More", goesTo: "extras" } },
                { type: "Text", props: { id: "faint", text: "Made by a small team", color: "background" } }] } });
            const refusedScreen = await post("/agent/v1/designs/screen", { name: "emberfall", baseRevision: 2, idempotencyKey: "subagent:refused",
              screen: { id: "hud", title: "In-game HUD", content: [{ type: "Heading", props: { id: "h" } }] } });
            // ADR-487: exact edits reach the service through the subagent's own bridge; a design written in blocks takes whole screens.
            const edit = await post("/agent/v1/designs/edit", { name: "emberfall", screen: "credits", idempotencyKey: "subagent:edit",
              edits: [{ old_str: "Back", new_str: "Return" }] });
            // ADR-366: the subagent sees a screen as an image and gets a link for its own browser.
            const image = await post("/agent/v1/designs/image", { name: "emberfall", screen: "title" });
            const target = await post("/agent/v1/designs/target", { name: "emberfall", screen: "hud" });
            subagent.resolve({ listed: [listed.status, await listed.json()], read: [read.status, await read.json()], tokenFile: [tokenFile.status, await tokenFile.json()], write: write.status,
              screen: [screen.status, await screen.json()], refusedScreen: [refusedScreen.status, await refusedScreen.json()], agentId: assignment.agentId,
              edit: [edit.status, await edit.json()],
              designs: taskContext.designs, visualDirection: taskContext.visualDirection, engineering: taskContext.engineering,
              image: [image.status, await image.json()], target: [target.status, await target.json()] });
          } catch (error) { subagent.reject(error); throw error; }
          finally { input.agentBridge.revoke(assignment.attemptId); }
          return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Fixture remains open." };
        },
      };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-designs",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/studio/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    const project = await context.loadProject("studio");
    const session = context.managerContextBridge.provision({ projectId: "studio", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:design", attemptId: "manager:design",
      contextReceiptId: "receipt:design", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const agentHeaders = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
    const tool = async (name, args, requestId) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
        body: JSON.stringify({ requestId, arguments: args }) });
      return { status: response.status, body: await response.json() };
    };
    const cockpit = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=studio`, { headers });
      assert.equal(response.status, 200);
      return parseCockpitProjection((await response.json()).projection).workHierarchy;
    };
    const fixtures = new FakeProjectDesignFactory();

    // Before any design, the cockpit lists none; the Agent designs the game's screens.
    assert.equal((await cockpit()).designs, undefined);
    const designed = await tool("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() }, "request:design");
    assert.deepEqual([designed.status, designed.body.status, designed.body.cite, designed.body.design.revision], [200, "recorded", "Designs/emberfall", 1]);
    assert.deepEqual((await cockpit()).designs.map(({ name, title, screens, revision, savedBy }) => [name, title, screens, revision, savedBy]),
      [["emberfall", "Emberfall screens", 2, 1, "agent"]]);

    // Design mode reads it to draw it, with its saved revisions.
    const read = await fetch(`${base}/projects/studio/designs/emberfall`, { headers });
    assert.equal(read.status, 200);
    const view = parseProjectDesignView((await read.json()).design);
    assert.deepEqual([view.revision, view.savedBy, view.tokens.font, view.screens.map(({ id }) => id), view.history.map(({ revision }) => revision)],
      [1, "agent", "rounded", ["title", "hud"], [1]]);
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall`)).status, 401);

    // The human saves an edit as the next revision; it does not wake the Agent.
    const turnsBefore = decisions;
    const edited = structuredClone(fixtures.gameScreens());
    edited.screens[0].content[0].props.content[2].props.label = "Play now";
    const saved = await fetch(`${base}/projects/studio/designs/emberfall`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 1, design: edited, idempotencyKey: "design:human-1" }) });
    assert.equal(saved.status, 202, await saved.clone().text());
    const savedBody = await saved.json();
    const savedView = parseProjectDesignView(savedBody.design);
    assert.deepEqual([savedBody.accepted, savedView.revision, savedView.savedBy, savedView.screens[0].content[0].props.content[2].props.label],
      [true, 2, "human", "Play now"]);
    const stale = await fetch(`${base}/projects/studio/designs/emberfall`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 1, design: fixtures.gameScreens(), idempotencyKey: "design:human-stale" }) });
    assert.deepEqual([stale.status, (await stale.json()).code], [409, "DESIGN_REVISION_CONFLICT"]);
    const invalid = await fetch(`${base}/projects/studio/designs/emberfall`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 2, design: { ...fixtures.gameScreens(), screens: [] }, idempotencyKey: "design:human-invalid" }) });
    assert.deepEqual([invalid.status, (await invalid.json()).code], [400, "DESIGN_SCREENS_INVALID"]);
    assert.equal(decisions, turnsBefore, "a human save never wakes the Agent");

    // The Agent's overview says the human saved last; its stale write is refused with how to recover, and its read shows the human's edit.
    const overview = (await tool("get_project_context", {}, "request:overview")).body;
    assert.deepEqual(overview.designs, [{ cite: "Designs/emberfall", title: "Emberfall screens", screens: 2, revision: 2, savedBy: "human" }]);
    assert.match(overview.designGuidance, /Hand design work to subagents as you hand out code/u);
    const refused = await tool("design_write", { name: "emberfall", expectedRevision: 1, design: fixtures.gameScreens({ title: "Emberfall, v2" }) }, "request:stale");
    assert.deepEqual([refused.status, refused.body.status, refused.body.code], [409, "rejected", "DESIGN_REVISION_CONFLICT"]);
    assert.match(refused.body.instruction, /the human may have edited it in Design mode/u);
    const reread = (await tool("design_read", { name: "emberfall" }, "request:read")).body;
    assert.deepEqual([reread.design.revision, reread.design.savedBy], [2, "human"]);
    assert.ok(reread.outline.split("\n").includes('  - Button play: "Play now" (size large)'), reread.outline);

    // ADR-360 step 4: the design is a Design artifact in the Agent's catalog, read as the same outline at either revision.
    assert.deepEqual([overview.artifacts.counts.design, overview.artifacts.newest.map(({ cite, type }) => [cite, type])],
      [1, [["Artifacts/design:emberfall", "design"]]]);
    const artifacts = async (operation, body) => {
      const response = await fetch(new URL(`/agent/v1/artifacts/${operation}`, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
        body: JSON.stringify(body) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    assert.deepEqual((await artifacts("list", { type: "design" })).artifacts.map(({ id, type, version, savedBy, cite }) => [id, type, version, savedBy, cite]),
      [["design:emberfall", "design", 2, "human", "Artifacts/design:emberfall"]]);
    assert.equal((await artifacts("read", { id: "design:emberfall" })).outline, reread.outline);
    const firstRevision = await artifacts("read", { id: "design:emberfall", version: 1 });
    assert.deepEqual([firstRevision.artifact.version, firstRevision.artifact.savedBy, firstRevision.outline.split("\n")[0]],
      [1, "agent", 'Designs/emberfall, revision 1: "Emberfall screens", saved by the Agent. The title screen and the in-game HUD.']);

    // ADR-366: the human's preview shows each screen as the packaged Chromium drew it; one render draws the revision, and the cache serves the rest.
    const hud = await fetch(`${base}/projects/studio/designs/emberfall/screens/hud/image?revision=2`, { headers });
    assert.deepEqual([hud.status, hud.headers.get("content-type"), hud.headers.get("x-orchestra-design-revision")], [200, "image/png", "2"]);
    assert.deepEqual(new Uint8Array(await hud.arrayBuffer()), fakeDesignScreenPng("hud", 1280));
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall/screens/title/image`, { headers })).status, 200);
    assert.deepEqual(designRenderer.renders.map(({ revision, shots }) => [revision, shots.map(({ screenId, width }) => `${screenId}@${width}`)]),
      [[2, ["title@1280", "hud@1280"]]]);
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall/screens/credits/image`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall/screens/hud/image`)).status, 401);
    // The Agent sees the same kept image, named by title, and gets a link for its own browser.
    const designBridge = async (operation, body) => {
      const response = await fetch(new URL(`/agent/v1/designs/${operation}`, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
        body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const shot = await designBridge("image", { name: "emberfall", screen: "Title screen" });
    assert.deepEqual([shot.status, shot.body.cite, shot.body.revision, shot.body.screen.id, shot.body.mediaType, shot.body.screens.length],
      [200, "Designs/emberfall", 2, "title", "image/png", 2]);
    assert.deepEqual(new Uint8Array(Buffer.from(shot.body.data, "base64")), fakeDesignScreenPng("title", 1280));
    assert.equal(designRenderer.renders.length, 1, "the Agent reads the image the human's preview drew");
    const link = await designBridge("target", { name: "emberfall" });
    assert.deepEqual([link.status, link.body.protocol, link.body.browserEngine, link.body.targetUrl, link.body.width, link.body.screen],
      [200, "playwright-mcp", "chromium", "http://127.0.0.1:43210/d/design-view-0001/", 1344, undefined]);
    assert.equal(Date.parse(link.body.expiresAt), 1_000_000 + 15 * 60_000);
    const unknown = await designBridge("image", { name: "emberfall", screen: "credits" });
    assert.deepEqual([unknown.status, unknown.body.code], [400, "DESIGN_SCREEN_UNKNOWN"], "the agent learns which argument to fix");
    assert.deepEqual((await designBridge("image", { name: "emberfall", size: "large" })).status, 400);
    // The Designs folder's read lists the screens to ask for.
    assert.deepEqual((await artifacts("read", { id: "design:emberfall" })).screens,
      [{ id: "title", title: "Title screen", device: "desktop" }, { id: "hud", title: "In-game HUD", device: "desktop" }]);

    // File-writing Tasks inherit the project's engineering choices even with no configured check commands.
    const engineering = { enabled: true, documentation: true, observability: false, regressionTests: true,
      autoFormat: false, selfReview: true };
    const preferences = await fetch(`${base}/projects/studio/checks`, { method: "PUT",
      headers: { ...headers, "idempotency-key": "studio:engineering" },
      body: JSON.stringify({ expectedVersion: 0, idempotencyKey: "studio:engineering",
        settings: { commands: [], holdMerge: false, timeoutMinutes: 10, engineering } }) });
    assert.equal(preferences.status, 200, await preferences.clone().text());

    // A Task citing the design: its subagent reads it through its own bridge session and designs a screen; the Agent's commands refuse it.
    const delegated = await tool("delegate_work", { title: "Title screen", objective: "Build the title screen of Designs/emberfall",
      assignments: [{ ref: "title", profileId: "worker", title: "Build the title screen", kind: "implementation", artifactPolicy: "workspaceChanges",
        instructions: "Build the title screen of Designs/emberfall: its Stack, heading, tagline and buttons on the design's tokens.",
        acceptanceCriteria: ["The screen matches Designs/emberfall"], evidenceRequirements: ["A browser check with a screenshot"] }] }, "request:delegate");
    assert.ok(delegated.body.requestId, JSON.stringify(delegated.body));
    const seen = await subagent.promise;
    assert.deepEqual(seen.engineering, engineering);
    assert.deepEqual([seen.listed[0], seen.listed[1].designs.map(({ name, revision, savedBy }) => [name, revision, savedBy])], [200, [["emberfall", 2, "human"]]]);
    assert.deepEqual([seen.read[0], seen.read[1].cite, seen.read[1].design.revision], [200, "Designs/emberfall", 2]);
    assert.match(seen.read[1].outline, /^Designs\/emberfall, revision 2: "Emberfall screens", saved by the human\./u);
    assert.deepEqual([seen.tokenFile[0], seen.tokenFile[1].cite, seen.tokenFile[1].revision, seen.tokenFile[1].file, seen.tokenFile[1].tokens.$extensions["orchestra.design"].cite],
      [200, "Designs/emberfall", 2, "design-tokens/emberfall.tokens.json", "Designs/emberfall"]);
    assert.equal(seen.tokenFile[1].tokens.color.primary.$value.hex, seen.read[1].design.tokens.colors.primary);
    assert.ok([401, 403, 404].includes(seen.write), `a subagent's credential has no manager design_write (${seen.write})`);
    assert.deepEqual([seen.screen[0], seen.screen[1].status, seen.screen[1].design.revision, seen.screen[1].design.savedBy, seen.screen[1].warnings[0]],
      [200, "recorded", 3, "subagent", "screens[2].content[1].props.goesTo: this design has no screen extras yet"]);
    assert.match(seen.screen[1].warnings[1], /^screens\[2\]\.content\[2\]\.props\.color \(Text faint\): background (#[0-9a-f]{6}) on background \1 is 1:1; words need 4\.5:1\./u);
    assert.equal(seen.screen[1].warnings.length, 2);
    assert.equal(seen.screen[1].design.savedByAgent, seen.agentId);
    assert.deepEqual([seen.refusedScreen[0], seen.refusedScreen[1]], [400, { status: "rejected", code: "DESIGN_PROP_INVALID",
      instruction: "screen.content[0].props.text: required for a Heading" }]);
    assert.deepEqual([seen.edit[0], seen.edit[1].status, seen.edit[1].code], [400, "rejected", "DESIGN_EDIT_HTML_ONLY"]);
    // The subagent's save is on record as its own; the cockpit and Design mode name it, and the human's edit and the look stay.
    assert.deepEqual((await cockpit()).designs.map(({ revision, screens, savedBy, savedByAgent }) => [revision, screens, savedBy, savedByAgent]),
      [[3, 3, "subagent", seen.agentId]]);
    const afterSubagent = parseProjectDesignView((await (await fetch(`${base}/projects/studio/designs/emberfall`, { headers })).json()).design);
    assert.deepEqual([afterSubagent.screens.map(({ id }) => id), afterSubagent.screens[0].content[0].props.content[2].props.label, afterSubagent.history[0].savedBy],
      [["title", "hud", "credits"], "Play now", "subagent"]);
    // ADR-360 step 3: the Task cites the design, so it carries the design's outline from its first activation.
    assert.deepEqual(seen.designs.map(({ cite, revision }) => [cite, revision]), [["Designs/emberfall", 2]]);
    assert.equal(seen.visualDirection.cite, "Designs/emberfall");
    assert.equal(seen.visualDirection.revision, 2);
    assert.equal(seen.visualDirection.summary, "The title screen and the in-game HUD.");
    assert.match(seen.designs[0].outline, /^Designs\/emberfall, revision 2: "Emberfall screens", saved by the human\. The title screen and the in-game HUD\.\nTokens: /u);
    assert.ok(seen.designs[0].outline.includes('Button play: "Play now"'), seen.designs[0].outline);
    assert.deepEqual([seen.image[0], seen.image[1].screen.id, seen.image[1].data], [200, "title", Buffer.from(fakeDesignScreenPng("title", 1280)).toString("base64")]);
    assert.deepEqual([seen.target[0], seen.target[1].targetUrl, seen.target[1].width], [200, "http://127.0.0.1:43210/d/design-view-0002/?screen=hud", 1280]);
    assert.equal(parseProjectDesignView((await (await fetch(`${base}/projects/studio/designs/emberfall`, { headers })).json()).design).revision, 3);

    // The human removes it at the revision seen; earlier revisions stay readable by number only while it exists.
    const removed = await fetch(`${base}/projects/studio/designs/emberfall/remove`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 3, idempotencyKey: "design:remove" }) });
    assert.deepEqual([removed.status, await removed.json()], [202, { accepted: true, revision: 4 }]);
    assert.equal((await cockpit()).designs, undefined);
    assert.deepEqual((await tool("design_list", {}, "request:list")).body.designs, []);
    assert.deepEqual((await artifacts("list", { type: "design" })).artifacts, []);
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall`, { headers })).status, 404);
  });
}

/** ADR-360 step 2: a message sent from Design mode names the design in view; the service checks it, the Agent's turn reads it and the chat shows it. */
async function verifyDesignConversation() {
  await assertContractCase("UI-175/UI-157: a message from Design mode names the design, screen and block in view for the Agent, after the service checks them", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-talk-"));
    let context, steering = false;
    const turn = Promise.withResolvers(), steered = Promise.withResolvers();
    const runtime = await startSidecar({ dataRoot: root, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async request => { turn.resolve(request); return { kind: "conversation", reply: "On it." }; } },
        // A native turn of the Agent that takes steered input while it runs.
        agentAttemptControls: {
          observeActiveAttempts: () => steering ? [{ agentId: "lead", agentAttemptId: "native-design", version: 1, state: "running", phase: "working" }] : [],
          interrupt: async () => assert.fail("steering never interrupts the Agent's turn"),
          steer: async steer => { steered.resolve(steer); return true; },
        },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => ({ ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Unused." }),
      };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-talk",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/studio/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    const project = await context.loadProject("studio");
    const session = context.managerContextBridge.provision({ projectId: "studio", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:design", attemptId: "manager:design",
      contextReceiptId: "receipt:design", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const designed = await fetch(new URL("/agent/v1/manager/design_write", context.agentBridgeEndpoint()), { method: "POST",
      headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "request:design", arguments: { name: "emberfall", expectedRevision: 0, design: new FakeProjectDesignFactory().gameScreens() } }) });
    assert.equal(designed.status, 200, await designed.clone().text());

    const cockpit = async () => parseCockpitProjection((await (await fetch(`${base}/client/cockpit?projectId=studio`, { headers })).json()).projection);
    const room = await cockpit();
    const post = (key, design, content = "Make the play button bigger") => fetch(`${base}/phase3/channels/${room.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId: "studio", expectedVersion: room.selectedChannelVersion, content, design, idempotencyKey: key }) });

    // A screen or block the design does not have at that revision is refused before anything is recorded, and so is a malformed one.
    const missingScreen = await post("talk:missing-screen", { name: "emberfall", revision: 1, screenId: "credits" });
    assert.deepEqual([missingScreen.status, (await missingScreen.json()).code], [400, "DESIGN_FOCUS_NOT_FOUND"]);
    const missingBlock = await post("talk:missing-block", { name: "emberfall", revision: 1, screenId: "title", blockId: "quit" });
    assert.equal(missingBlock.status, 400);
    const laterRevision = await post("talk:later-revision", { name: "emberfall", revision: 2, screenId: "title" });
    assert.equal(laterRevision.status, 400);
    const malformed = await post("talk:malformed", { name: "Emberfall", revision: 1, screenId: "title" });
    assert.equal(malformed.status, 400);
    assert.equal((await cockpit()).committed.filter(entry => entry.kind === "message" && entry.author.kind === "human").length, 0);

    // The human asks about the title screen's Play button: the Agent's turn names it beside the message.
    const asked = await post("talk:play", { name: "emberfall", revision: 1, screenId: "title", blockId: "play" });
    assert.equal(asked.status, 202, await asked.clone().text());
    const request = await turn.promise;
    const message = request.conversation.find(({ content }) => content === "Make the play button bigger");
    assert.deepEqual([message.authorKind, message.design], ["human", { cite: "Designs/emberfall", revision: 1, screen: "title", block: "play" }]);
    assert.ok(request.projectContext.projectDesigns.some(({ name }) => name === "emberfall"));

    // The chat shows the design on the human's message.
    const shown = (await cockpit()).committed.find(entry => entry.kind === "message" && entry.body === "Make the play button bigger");
    assert.deepEqual(shown.design, { name: "emberfall", revision: 1, screenId: "title", blockId: "play" });

    // Steered into the Agent's running turn, a message carries only text, so the design in view follows it in words.
    steering = true;
    const current = await cockpit();
    const steer = await fetch(`${base}/phase3/channels/${current.selectedChannelId}/messages`, { method: "POST", headers,
      body: JSON.stringify({ projectId: "studio", expectedVersion: current.selectedChannelVersion, content: "Use the accent color",
        design: { name: "emberfall", revision: 1, screenId: "hud" }, agentInput: { mode: "steer", agentId: "lead", agentAttemptId: "native-design", expectedVersion: 1 },
        idempotencyKey: "talk:steer" }) });
    assert.equal(steer.status, 202, await steer.clone().text());
    assert.equal((await steered.promise).content, "Use the accent color\n\nIn Design mode the human has Designs/emberfall open at revision 1, on screen hud.");
  });
}

/** ADR-360 step 4: a phase review shows the design its phase cites as it stood when the phase was submitted, read from the design's own history. */
async function verifyDesignReview() {
  await assertContractCase("ADR-360 step 4/UI-175/UI-157: a phase review keeps the revision its phase was submitted with, and says when a newer one or a removal follows", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-review-"));
    let context;
    const runtime = await startSidecar({ dataRoot: root, workExecutorFactory: async input => {
      context = input;
      return {
        managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Planned." }) },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async () => { throw new Error("NO_TASKS_IN_THIS_CHECK"); },
      };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-review",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    assert.equal((await fetch(`${base}/projects/studio/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } })).status, 200);
    const project = await context.loadProject("studio");
    const session = context.managerContextBridge.provision({ projectId: "studio", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:review", attemptId: "manager:review",
      contextReceiptId: "receipt:review", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const tool = async (name, args, requestId) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) });
      return { status: response.status, body: await response.json() };
    };
    const review = async () => {
      const response = await fetch(`${base}/client/cockpit?projectId=studio`, { headers });
      assert.equal(response.status, 200);
      return parseCockpitProjection((await response.json()).projection).workHierarchy.plan?.review;
    };
    const designs = new FakeProjectDesignFactory();
    const plans = new FakeProjectPlanFactory();

    // The Agent designs the screens, then plans and submits a phase that builds the title screen from them.
    assert.equal((await tool("design_write", { name: "emberfall", expectedRevision: 0, design: designs.gameScreens() }, "request:design")).status, 200);
    const planned = await tool("plan_edit", { expectedVersion: 0, ops: plans.gamePlanOps([{ op: "addTask", stageId: "phase-0", id: "title-screen",
      title: "Title screen", owner: "team", doneWhen: "Built as the title screen of Designs/emberfall" }]) }, "request:plan");
    assert.equal(planned.body.status, "recorded", JSON.stringify(planned.body));
    assert.equal((await tool("submit_stage", { expectedVersion: 1, ...plans.stageSubmission() }, "request:submit")).body.action, "stageSubmitted");
    const shown = { name: "emberfall", title: "Emberfall screens", revision: 1, screens: [{ id: "title", title: "Title screen" }] };
    assert.deepEqual((await review()).designs, [shown]);

    // The human saves the next revision: the review keeps the one the phase was submitted with and names the newer one.
    const saved = await fetch(`${base}/projects/studio/designs/emberfall`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 1, design: designs.gameScreens({ title: "Emberfall, after review" }), idempotencyKey: "design:after-review" }) });
    assert.equal(saved.status, 202, await saved.clone().text());
    assert.deepEqual((await review()).designs, [{ ...shown, latestRevision: 2 }]);
    // The review's revision stays readable, so the app draws its screens.
    const drawn = await fetch(`${base}/projects/studio/designs/emberfall?revision=1`, { headers });
    assert.equal(parseProjectDesignView((await drawn.json()).design).title, "Emberfall screens");

    // Removed, the design can no longer be drawn, and the review says so.
    const removed = await fetch(`${base}/projects/studio/designs/emberfall/remove`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 2, idempotencyKey: "design:remove" }) });
    assert.equal(removed.status, 202, await removed.clone().text());
    assert.deepEqual((await review()).designs, [{ ...shown, removed: true }]);
  });
}

/** ADR-389 stage B: a design shows a picture the human gave the project, drawn from the project's own Input; a picture it does not hold draws as a placeholder. */
async function verifyDesignImages() {
  await assertContractCase("ADR-389 stage B/UI-175/NFR-SEC-001: a design's Image shows a picture the human gave the project, read from its Inputs for the render and nothing else", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-images-"));
    const designRenderer = new FakeDesignScreenRenderer();
    const designViews = new FakeDesignViewGrants();
    const runtime = await startSidecar({ dataRoot: root, designRender: { renderer: designRenderer, views: designViews }, workExecutorFactory: async () => ({
      managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Noted." }) },
      assign: async () => { throw new Error("NO_TASKS_IN_THIS_CHECK"); },
      execute: async () => { throw new Error("NO_TASKS_IN_THIS_CHECK"); },
    }) });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-images",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1 } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const staffed = await fetch(`${base}/projects/studio/team`, { method: "PUT", headers, body: JSON.stringify({ expectedProjectRevision: 1, expectedVersion: 2,
      idempotencyKey: "project-design-images-team", team: { manager: { id: "lead", name: "Lead", role: "Project Manager", color: "#f58f86", runtimeKind: "codex-cli" },
        consultants: [] } }) });
    assert.equal(staffed.status, 200, await staffed.clone().text());
    // The human gives the project a photo in a message, which makes it one of the project's Inputs.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const uploaded = await fetch(`${base}/projects/studio/chat-attachments`, { method: "POST", headers: { "content-type": "application/octet-stream",
      "x-orchestra-session": runtime.sessionToken, "x-orchestra-file-name": encodeURIComponent("beans.png"), "x-orchestra-idempotency-key": "design-images-photo",
      "x-orchestra-declared-media-type": "image/png" }, body: png });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    const attachment = (await uploaded.json()).attachment;
    const cockpit = (await (await fetch(`${base}/client/cockpit?projectId=studio`, { headers })).json()).projection;
    const posted = await fetch(`${base}/phase3/channels/${cockpit.selectedChannelId}/messages`, { method: "POST", headers, body: JSON.stringify({
      projectId: "studio", expectedVersion: cockpit.selectedChannelVersion, content: "Our coffee beans.", attachmentIds: [attachment.attachmentId],
      idempotencyKey: "design-images-message" }) });
    assert.equal(posted.status, 202, await posted.clone().text());
    const photo = `input:${attachment.attachmentId.slice("attachment:".length)}`;
    const missing = `input:${"f".repeat(64)}`;

    // The human designs a screen that shows the photo, and one picture the project does not hold.
    const design = { title: "Shop", screens: [{ id: "shop", title: "Shop", content: [
      { type: "Image", props: { id: "beans", alt: "Coffee beans", ratio: "4:3", image: photo } },
      { type: "Image", props: { id: "later", alt: "Coming soon", image: missing } }] }] };
    const saved = await fetch(`${base}/projects/studio/designs/shop`, { method: "POST", headers,
      body: JSON.stringify({ expectedRevision: 0, design, idempotencyKey: "design-images-save" }) });
    assert.equal(saved.status, 202, await saved.clone().text());
    assert.equal(parseProjectDesignView((await saved.json()).design).screens[0].content[0].props.image, photo);
    // A URL is never an image.
    const url = await fetch(`${base}/projects/studio/designs/shop`, { method: "POST", headers, body: JSON.stringify({ expectedRevision: 1,
      design: { ...design, screens: [{ ...design.screens[0], content: [{ type: "Image", props: { id: "web", alt: "Web", image: "https://example.com/a.png" } }] }] },
      idempotencyKey: "design-images-url" }) });
    assert.deepEqual([url.status, (await url.json()).code], [400, "DESIGN_PROP_INVALID"]);

    // Drawing the screen hands the render the photo's own bytes from the project's Inputs; the missing picture is left to its placeholder.
    const drawn = await fetch(`${base}/projects/studio/designs/shop/screens/shop/image`, { headers });
    assert.deepEqual([drawn.status, drawn.headers.get("content-type")], [200, "image/png"]);
    assert.deepEqual(designRenderer.renders.map(({ images }) => images), [[{ ref: photo, mediaType: "image/png", byteLength: png.byteLength }]]);
    // Design mode reads the same photo through the human's artifact route.
    const media = await fetch(`${base}/projects/studio/artifacts/media?id=${encodeURIComponent(photo)}`, { headers });
    assert.deepEqual([media.status, media.headers.get("content-type"), Buffer.from(await media.arrayBuffer()).equals(png)], [200, "image/png", true]);
  });
}

/** Wait for a condition the composed service reaches asynchronously, failing after a bounded number of checks. */
async function until(read, label, attempts = 300) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/**
 * P10DESIGNPICTUREE2E-01 (ADR-488, P10IMAGEGEN-01): a picture's whole path. The human picks an image model; the Agent designs a screen
 * with a picture slot and files a design Task; its subagent makes the picture with generate_image, which a stand-in image service
 * answers, fills the slot with it as the Task's deliverable and delivers the file; Design mode then draws the screen with that picture.
 */
async function verifyDesignPictureFlow() {
  await assertContractCase("ADR-488/P10IMAGEGEN-01/UI-175/FR-TOOL-003: a design Task makes a picture, fills its slot and delivers it, and the screen draws it", { timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-picture-"));
    const workspace = await mkdtemp(join(tmpdir(), "orchestra-design-picture-task-"));
    let context;
    const subagent = Promise.withResolvers();
    void subagent.promise.catch(() => undefined);
    const designRenderer = new FakeDesignScreenRenderer();
    const images = new FakeOpenRouterImages();
    const imageModel = "maker/painter";
    const outputCustody = new FakeProjectOutputCustody();
    const outputs = new Map();
    const drivers = new FakeProviderAuthDriverRegistry({
      drivers: [{ driverId: "openrouter.api", providerKind: "openrouter", runtimeKind: "openrouter-api", displayName: "OpenRouter",
        authenticationMethods: ["apiKey"], nativeDriverId: "openrouter.api", loginQualified: true, disconnectQualified: true }],
      observations: { "openrouter.api": { installationState: "installed", authenticationState: "ready" } } });
    const runtime = await startSidecar({ dataRoot: root, designRender: { renderer: designRenderer, views: new FakeDesignViewGrants() },
      providerAuthDrivers: drivers, providerModelBrowser: new FakeProviderModelBrowser({ imageModels: [imageModel] }), openRouterImages: images,
      workExecutorFactory: async input => {
        context = input;
        return {
          outputCustody,
          prepareOutputSubmission: async ({ attemptId }) => outputs.has(attemptId) ? { revision: outputs.get(attemptId) } : null,
          managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "The hero picture is in." }) },
          assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
            executorId: "fixture", fence: 1 }),
          execute: async ({ taskContext, assignment }) => {
            const session = await input.agentBridge.provision({ task: taskContext,
              resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
                acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
              agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId }, {
                workspaceRoot: workspace,
                continuity: { attemptVersion: 1, assignmentGeneration: assignment.fence, leaseId: `lease:${assignment.attemptId}`,
                  leaseGeneration: assignment.fence, fence: assignment.fence },
              });
            const revision = "c".repeat(64);
            const artifactRefs = [`artifact:project-output-revision:${revision.slice(0, 32)}`];
            try {
              const post = (path, body, key) => fetch(new URL(path, input.agentBridgeEndpoint()), { method: "POST",
                headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json", ...(key === undefined ? {} : { "idempotency-key": key }) },
                body: JSON.stringify(body) });
              // 1. The subagent makes the picture with the human's image model, at the slot's ratio.
              const made = await post("/agent/v1/images/generate", { prompt: "A canvas tent pitched by a still lake at dusk, warm lantern light",
                aspectRatio: "16:9", requestKey: "picture-hero" }, "picture-hero");
              const receipt = await made.json();
              // 2. It fills the slot with the picture as this Task's deliverable.
              const picture = `deliverable:${taskContext.workItemId}/${receipt.path}`;
              const filled = await post("/agent/v1/designs/edit", { name: "camp", screen: "home", idempotencyKey: "fill-hero",
                pictures: [{ slot: "hero", picture, alt: "A canvas tent by a still lake at dusk" }] });
              // 3. Inspect the actual generated file and report it under the same path the design references.
              const bytes = await readFile(join(workspace, receipt.path));
              assert.deepEqual(bytes, FAKE_GENERATED_PNG);
              assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1, 1]);
              outputCustody.stage(taskContext.scope.projectId, { revision, files: [receipt.path], root: workspace });
              outputs.set(assignment.attemptId, revision);
              const submitted = await post("/agent/v1/updates", { kind: "submission", summary: "@manager Made the hero picture and filled its slot.",
                idempotencyKey: `${assignment.attemptId}:submission`, artifactRefs, checkRefs: [], files: [receipt.path],
                checks: [{ name: "creative-art", required: true, outcome: "passed", files: [receipt.path],
                  details: "Verified the 1 × 1 hero PNG dimensions and exact pixel fixture in the Task workspace." }] });
              subagent.resolve({ made: [made.status, receipt], filled: [filled.status, await filled.json()], submitted: [submitted.status, await submitted.json()],
                picture, taskId: taskContext.workItemId });
            } catch (error) { subagent.reject(error); throw error; }
            finally { input.agentBridge.revoke(assignment.attemptId); }
            return { ...assignment, effectiveIsolation: "fake_by_design", artifactRefs, logArtifactRefs: [], summary: "Made the hero picture." };
          },
        };
      } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); await rm(workspace, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const settings = async (path, body) => {
      const response = await fetch(`${base}/settings/provider-accounts${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };

    // The human connects an OpenRouter account and picks its image model.
    const before = await settings("");
    const created = await settings("", { expectedVersion: before.body.version, idempotencyKey: "picture-account", providerKind: "openrouter",
      runtimeKind: "openrouter-api", label: "Pictures", accountHint: null, authenticationMethod: "apiKey", driverId: "openrouter.api" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const profile = created.body.profiles.find(({ runtimeKind }) => runtimeKind === "openrouter-api");
    const keyed = await settings(`/${encodeURIComponent(profile.id)}/credential`, { expectedVersion: created.body.version, expectedProfileRevision: profile.revision,
      idempotencyKey: "picture-key", credentialRef: "openrouter-pictures", vaultVersion: 1 });
    assert.equal(keyed.status, 200, JSON.stringify(keyed.body));
    const verifying = keyed.body.profiles.find(({ id }) => id === profile.id);
    const verified = await settings(`/${encodeURIComponent(profile.id)}/verification/complete`, { expectedVersion: keyed.body.version,
      expectedProfileRevision: verifying.revision, idempotencyKey: "picture-verify" });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.profiles.find(({ id }) => id === profile.id).state, "ready");
    const chosen = await settings("/model-preferences", { expectedVersion: verified.body.version, idempotencyKey: "picture-model",
      runtimeKind: "openrouter-api", enabledModelIds: [], defaultModelId: "", imageModelId: imageModel, imageProviderProfileId: profile.id });
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));

    // A project whose Agent designs a camp site's home screen with a hero picture slot.
    const agent = id => ({ id, name: id, role: "Designer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const project = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-picture",
      project: { id: "camp", name: "Camp", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(project.status, 201, await project.clone().text());
    assert.equal((await fetch(`${base}/projects/camp/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } })).status, 200);
    const registered = await context.loadProject("camp");
    const session = context.managerContextBridge.provision({ projectId: "camp", projectRevision: registered.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:picture", attemptId: "manager:picture",
      contextReceiptId: "receipt:picture", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const tool = async (name, args, requestId) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) });
      return { status: response.status, body: await response.json() };
    };
    const designed = await tool("design_write", { name: "camp", expectedRevision: 0, design: { format: "html", title: "Camp",
      css: ".hero { display: grid; gap: 16px; } .art { aspect-ratio: 16 / 9; background: var(--design-surface); border-radius: var(--design-radius); }",
      screens: [{ id: "home", title: "Home", html: "<main><section class=\"hero\"><div class=\"art\" role=\"img\" aria-label=\"A tent pitched by a lake at dusk\" "
        + "data-picture=\"hero\" data-ratio=\"16:9\"></div><h1>Sleep by the water</h1></section></main>" }] } }, "request:design");
    assert.deepEqual([designed.status, designed.body.status], [200, "recorded"], JSON.stringify(designed.body));
    const delegated = await tool("delegate_work", { title: "Hero picture", objective: "Give Designs/camp its hero picture",
      assignments: [{ ref: "hero", profileId: "worker", title: "Make the hero picture of Designs/camp", kind: "design", artifactPolicy: "projectOutput",
        instructions: "Make the picture for the hero slot of Designs/camp with generate_image at 16:9, fill the slot with it and deliver the file.",
        acceptanceCriteria: ["The hero slot of Designs/camp shows the delivered picture"], evidenceRequirements: ["The delivered picture"] }] }, "request:delegate");
    assert.equal(delegated.status, 200, JSON.stringify(delegated.body));
    const seen = await subagent.promise;

    // The stand-in drew one picture with the human's model, for this Task, and the receipt names it in the Task's workspace.
    assert.deepEqual(images.requests.map(({ modelId, aspectRatio, authority }) => [modelId, aspectRatio, authority.runId, authority.operationId]),
      [[imageModel, "16:9", seen.taskId, "picture-hero"]]);
    assert.equal(seen.made[0], 200, JSON.stringify(seen.made[1]));
    assert.match(seen.made[1].path, /^generated-images\/image-[0-9a-f-]{36}\.png$/u);
    assert.deepEqual([seen.made[1].mediaType, seen.made[1].bytes], ["image/png", FAKE_GENERATED_PNG.length]);
    // The slot holds the picture, and no slot is left open.
    assert.deepEqual([seen.filled[0], seen.filled[1].status, seen.filled[1].openSlots], [200, "recorded", []], JSON.stringify(seen.filled[1]));
    assert.deepEqual([seen.submitted[0], seen.submitted[1].kind], [202, "submission"], JSON.stringify(seen.submitted[1]));

    // Once the Task delivers, the human reads the picture as a deliverable, and Design mode draws the screen with its bytes.
    const media = `${base}/projects/camp/artifacts/media?id=${encodeURIComponent(`deliverable:${seen.taskId}`)}&path=${encodeURIComponent(seen.made[1].path)}`;
    const delivered = await until(async () => { const response = await fetch(media, { headers }); return response.status === 200 ? response : undefined; },
      "the delivered picture");
    assert.deepEqual([delivered.headers.get("content-type"), Buffer.from(await delivered.arrayBuffer()).equals(FAKE_GENERATED_PNG)], ["image/png", true]);
    const drawn = await fetch(`${base}/projects/camp/designs/camp/screens/home/image`, { headers });
    assert.deepEqual([drawn.status, drawn.headers.get("content-type")], [200, "image/png"]);
    assert.deepEqual(designRenderer.renders.at(-1).images, [{ ref: seen.picture, mediaType: "image/png", byteLength: FAKE_GENERATED_PNG.length }]);
  });
}

/** ADR-484: the Agent suggests themes for a design, Design mode's Themes reads them with the catalog, and the human applies one. */
async function verifyDesignThemes() {
  await assertContractCase("ADR-484/UI-175/UI-157/NFR-SEC-001: the Agent's suggested themes reach Design mode's Themes with the filtered catalog, the human applies one as the next revision, and nothing else may", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-themes-"));
    let context;
    let decisions = 0;
    const runtime = await startSidecar({ dataRoot: root, workExecutorFactory: async input => {
      context = input;
      return { managerTurns: { prepare: async () => {}, decide: async () => { decisions += 1; return { kind: "conversation", reply: "Themed." }; } } };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-themes",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/studio/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());
    const project = await context.loadProject("studio");
    const session = context.managerContextBridge.provision({ projectId: "studio", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:themes", attemptId: "manager:themes",
      contextReceiptId: "receipt:themes", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const agentHeaders = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };
    const tool = async (name, args, requestId) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST", headers: agentHeaders,
        body: JSON.stringify({ requestId, arguments: args }) });
      return { status: response.status, body: await response.json() };
    };
    const fixtures = new FakeProjectDesignFactory();

    // The Agent browses the catalog, designs, and writes three suggestions with its first applied.
    const browsed = await tool("design_themes", { mode: "dark", fits: "games" }, "request:themes");
    assert.equal(browsed.status, 200);
    assert.ok(browsed.body.themes.length > 0 && browsed.body.themes.every(({ mode }) => mode === "dark"));
    assert.equal((await tool("design_write", { name: "emberfall", expectedRevision: 0, design: fixtures.gameScreens() }, "request:design")).status, 200);
    const suggestions = [{ theme: "synthwave", reason: "Neon retro for an arcade feel." }, { theme: "halloween", reason: "Moody orange for night levels." },
      { theme: "cyberpunk-neon-dark", reason: "Electric pink on deep navy." }];
    const suggested = await tool("design_theme_write", { name: "emberfall", expectedRevision: 1, theme: "synthwave", suggestions }, "request:suggest");
    assert.deepEqual([suggested.status, suggested.body.status, suggested.body.design.revision, suggested.body.theme], [200, "recorded", 2, "synthwave"]);

    // Design mode's Themes reads the suggestions with the catalog themes they name, and the catalog filtered as the human asks.
    const themes = await fetch(`${base}/projects/studio/designs/emberfall/themes?mode=light&fits=dashboards`, { headers });
    assert.equal(themes.status, 200, await themes.clone().text());
    assert.equal(themes.headers.get("cache-control"), "no-store");
    const catalog = parseProjectDesignThemesView((await themes.json()).catalog);
    assert.deepEqual([catalog.design, catalog.revision, catalog.theme.id, catalog.suggestions.map(({ theme, reason }) => [theme.id, reason])],
      ["emberfall", 2, "synthwave", suggestions.map(({ theme, reason }) => [theme, reason])]);
    assert.ok(catalog.themes.length > 0 && catalog.themes.every(({ mode, fits }) => mode === "light" && fits.includes("dashboards")));
    assert.ok(catalog.total >= 100 && catalog.filters.moods.includes("calm"));
    const refusedFilter = await fetch(`${base}/projects/studio/designs/emberfall/themes?mood=sleepy`, { headers });
    assert.deepEqual([refusedFilter.status, (await refusedFilter.json()).code], [400, "DESIGN_THEME_FILTER_INVALID"]);

    // The human applies another theme as the next revision; it does not wake the Agent, and the screens stay.
    const turnsBefore = decisions;
    const applied = await fetch(`${base}/projects/studio/designs/emberfall/theme`, { method: "POST", headers,
      body: JSON.stringify({ theme: "halloween", expectedRevision: 2, idempotencyKey: "design:theme-1" }) });
    assert.equal(applied.status, 202, await applied.clone().text());
    const appliedView = parseProjectDesignView((await applied.json()).design);
    assert.deepEqual([appliedView.revision, appliedView.savedBy, appliedView.theme, appliedView.screens.map(({ id }) => id), appliedView.themeSuggestions],
      [3, "human", "halloween", ["title", "hud"], suggestions]);
    assert.equal(decisions, turnsBefore, "a human's theme never wakes the Agent");
    const stale = await fetch(`${base}/projects/studio/designs/emberfall/theme`, { method: "POST", headers,
      body: JSON.stringify({ theme: "dracula", expectedRevision: 2, idempotencyKey: "design:theme-stale" }) });
    assert.deepEqual([stale.status, (await stale.json()).code], [409, "DESIGN_REVISION_CONFLICT"]);
    const unknown = await fetch(`${base}/projects/studio/designs/emberfall/theme`, { method: "POST", headers,
      body: JSON.stringify({ theme: "no-such-theme", expectedRevision: 3, idempotencyKey: "design:theme-unknown" }) });
    assert.deepEqual([unknown.status, (await unknown.json()).code], [400, "DESIGN_THEME_UNKNOWN"]);

    // Deny by default: no session, or an agent's bridge token on the human's route, reads nothing and changes nothing.
    assert.equal((await fetch(`${base}/projects/studio/designs/emberfall/themes`)).status, 401);
    const asAgent = await fetch(`${base}/projects/studio/designs/emberfall/theme`, { method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`,
      "content-type": "application/json" }, body: JSON.stringify({ theme: "dracula", expectedRevision: 3, idempotencyKey: "design:theme-agent" }) });
    // ADR-113: an agent's capability token is never a human credential; the human's routes do not exist for it.
    assert.deepEqual([asAgent.status, (await asAgent.json()).code], [404, "RESOURCE_NOT_FOUND"]);
    const reread = (await tool("design_read", { name: "emberfall" }, "request:read")).body;
    assert.deepEqual([reread.design.revision, reread.design.theme, reread.design.savedBy], [3, "halloween", "human"]);
  });
}

/** ADR-485: New design lists the templates with a picture of each, the human starts a design from one, and the Agent starts one too. */
async function verifyDesignTemplates() {
  await assertContractCase("ADR-485/UI-175/UI-157/NFR-SEC-001: New design lists the templates with a picture of each, the human and the Agent each start a design from one, and nothing else may", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-design-templates-"));
    let context;
    let decisions = 0;
    const designRenderer = new FakeDesignScreenRenderer();
    const runtime = await startSidecar({ dataRoot: root, designRender: { renderer: designRenderer, views: new FakeDesignViewGrants() }, workExecutorFactory: async input => {
      context = input;
      return { managerTurns: { prepare: async () => {}, decide: async () => { decisions += 1; return { kind: "conversation", reply: "Started." }; } } };
    } });
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${runtime.port}`;
    const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
    const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
    const created = await fetch(`${base}/projects`, { method: "POST", headers, body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-design-templates",
      project: { id: "studio", name: "Studio", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
        team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
    assert.equal(created.status, 201, await created.clone().text());
    const activated = await fetch(`${base}/projects/studio/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
    assert.equal(activated.status, 200, await activated.clone().text());

    // New design reads the templates, as the wire contract checks them, and a picture of each that the packaged Chromium drew once.
    const listed = await fetch(`${base}/projects/studio/design-templates`, { headers });
    assert.deepEqual([listed.status, listed.headers.get("cache-control")], [200, "no-store"]);
    const catalog = parseProjectDesignTemplatesView((await listed.json()).catalog);
    assert.deepEqual(catalog.templates.map(({ id }) => id), ["dashboard", "analytics-admin", "support-inbox",
      "rail-journey", "museum-visit", "apartment-finder", "record-label", "trail-guide",
      "landing", "conference-program", "restaurant-menu", "saas-landing", "pricing-page",
      "developer-tool", "app-launch", "agency", "portfolio", "auth", "shop", "storefront", "blog", "clean-blog", "resume", "assessment", "mobile-app",
      "food-order", "community-feed", "team-chat", "workout-tracker", "game-menus"]);
    // ADR-486: an adapted template names where it came from and its licence; Orchestra's own carry no source.
    assert.ok(catalog.templates.every(({ themeName, screens, source }) => themeName.length > 0 && screens.length >= (source === undefined ? 3 : 1)));
    assert.deepEqual(catalog.templates.find(({ id }) => id === "agency").source,
      { name: "Start Bootstrap Agency", url: "https://github.com/StartBootstrap/startbootstrap-agency", licence: "MIT" });
    assert.equal(catalog.templates.find(({ id }) => id === "dashboard").source, undefined);
    for (let round = 0; round < 2; round += 1) {
      const picture = await fetch(`${base}/projects/studio/design-templates/auth/image`, { headers });
      assert.deepEqual([picture.status, picture.headers.get("content-type")], [200, "image/png"]);
      assert.deepEqual(new Uint8Array(await picture.arrayBuffer()), fakeDesignScreenPng("welcome", 390));
    }
    assert.deepEqual(designRenderer.renders.map(({ name, shots }) => [name, shots]), [["auth", [{ screenId: "welcome", width: 390, height: 844 }]]]);
    const unknownPicture = await fetch(`${base}/projects/studio/design-templates/brochure/image`, { headers });
    assert.equal(unknownPicture.status, 404);

    // The human starts a design from a template; it does not wake the Agent.
    const started = await fetch(`${base}/projects/studio/designs/my-shop/template`, { method: "POST", headers,
      body: JSON.stringify({ template: "shop", title: "My shop", idempotencyKey: "design:template-1" }) });
    assert.equal(started.status, 202, await started.clone().text());
    const view = parseProjectDesignView((await started.json()).design);
    assert.deepEqual([view.name, view.revision, view.title, view.format, view.theme, view.savedBy, view.screens.map(({ id }) => id)],
      ["my-shop", 1, "My shop", "html", "sage-garden", "human", ["catalog", "product", "cart", "checkout"]]);
    assert.equal(decisions, 0, "a human's new design never wakes the Agent");
    const taken = await fetch(`${base}/projects/studio/designs/my-shop/template`, { method: "POST", headers,
      body: JSON.stringify({ template: "blog", idempotencyKey: "design:template-2" }) });
    assert.deepEqual([taken.status, (await taken.json()).code], [409, "DESIGN_REVISION_CONFLICT"]);
    const unknown = await fetch(`${base}/projects/studio/designs/brochure/template`, { method: "POST", headers,
      body: JSON.stringify({ template: "brochure", idempotencyKey: "design:template-3" }) });
    assert.deepEqual([unknown.status, (await unknown.json()).code], [400, "DESIGN_TEMPLATE_UNKNOWN"]);

    // The Agent lists them and starts one too, and reads the human's.
    const project = await context.loadProject("studio");
    const session = context.managerContextBridge.provision({ projectId: "studio", projectRevision: project.revision, agentId: "lead", workspaceRoot: root,
      runtimeKind: "codex-cli" });
    await context.managerContextBridge.activate(session.subjectId, { sourceMessageId: "message:templates", attemptId: "manager:templates",
      contextReceiptId: "receipt:templates", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
    const tool = async (name, args, requestId) => {
      const response = await fetch(new URL(`/agent/v1/manager/${name}`, context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, arguments: args }) });
      return { status: response.status, body: await response.json() };
    };
    assert.deepEqual((await tool("design_templates", { fits: "games" }, "request:templates")).body.templates.map(({ id }) => id), ["game-menus"]);
    const agentStarted = await tool("design_from_template", { name: "emberfall", template: "game-menus", theme: "dracula" }, "request:template");
    assert.deepEqual([agentStarted.status, agentStarted.body.status, agentStarted.body.cite, agentStarted.body.theme], [200, "recorded", "Designs/emberfall", "dracula"]);
    assert.equal((await tool("design_read", { name: "my-shop", screen: "cart" }, "request:read")).body.design.savedBy, "human");
    // ADR-487/ADR-488/ADR-489: the Agent changes the human's shop in place and fills its drawn prints with one of the project's pictures.
    const edited = await tool("design_screen_edit", { name: "my-shop", screen: "cart", edits: [
      { old_str: "<a class=\"item-name\" href=\"screen:product\">Relief Studies</a>", new_str: "<a class=\"item-name\" href=\"screen:product\">Relief Studies, framed</a>" }],
    pictures: [{ slot: "prints", picture: "deliverable:task-9/generated-images/image-1.png", alt: "The Relief Studies pair, framed in oak" }] }, "request:edit");
    assert.deepEqual([edited.status, edited.body.status, edited.body.edited, edited.body.openSlots, edited.body.design.savedBy],
      [200, "recorded", { screen: "cart", edits: 1, cssEdits: 0, pictures: 1 }, [], "agent"]);

    // Deny by default: no session, or an agent's bridge token on the human's routes, lists nothing and starts nothing.
    assert.equal((await fetch(`${base}/projects/studio/design-templates`)).status, 401);
    const asAgent = await fetch(`${base}/projects/studio/designs/other/template`, { method: "POST", headers: { authorization: `Bearer ${session.bearerToken}`,
      "content-type": "application/json" }, body: JSON.stringify({ template: "blog", idempotencyKey: "design:template-agent" }) });
    assert.deepEqual([asAgent.status, (await asAgent.json()).code], [404, "RESOURCE_NOT_FOUND"]);
    const listedByAgent = await fetch(`${base}/projects/studio/design-templates`, { headers: { authorization: `Bearer ${session.bearerToken}` } });
    assert.equal(listedByAgent.status, 404);
    assert.equal((await fetch(`${base}/projects/studio/designs/other`, { headers })).status, 404);
  });
}

/** ADR-360/UI-175: the composed design path, the conversation about the design in view, the phase review's designs and (ADR-389 stage B) images, in order. */
export async function verifyContract() {
  await verifyDesignPath();
  await verifyDesignConversation();
  await verifyDesignReview();
  await verifyDesignImages();
  await verifyDesignPictureFlow();
  await verifyDesignThemes();
  await verifyDesignTemplates();
}
