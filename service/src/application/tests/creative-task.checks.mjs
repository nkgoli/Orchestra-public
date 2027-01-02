/** FR-TOOL-004 / PM-125. Exercise the same observations on initial dispatch, handoff and completion. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { checkSubmittedBrowser, creativeTaskGuidance, creativeReviewGap, taskCreativeContext, sceneEvidencePolicy } from "../../../dist/application/creative-task.js";
import { MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import { taskToolGuide as guideFor } from "../../../dist/application/task-tool-guide.js";
const taskToolGuide = (task, load) => guideFor(task, load, MCP_COMPONENTS);
import { creativeRequirements } from "../../../dist/domain/creative-requirements.js";
import { bindTaskWorkReport, parseTaskWorkReport, parseTaskWorkReportInput } from "../../../dist/domain/task-work-report.js";
import { taskEngineeringGuidance } from "../../../dist/infrastructure/runtime/engineering-standards.js";

function assignment(outcomeRef, brief = [], contract = {}) {
  const task = { outcomeRef, executionContract: { action: "work", artifactPolicy: "projectOutput",
    acceptanceCriteria: [], evidenceRequirements: [], ...contract } };
  return { ...task, ...taskCreativeContext(task, creativeRequirements(brief)) };
}

const visual = (name, files, details) => ({ name: "visual-" + name, kind: "browser", required: true, outcome: "passed", files, details });
const size = (width, height) => ({ pngSize: { width, height } });
const digest = text => createHash("sha256").update(text).digest("hex");
const check = (medium, files, details) => ({ name: "creative-" + medium, outcome: "passed", required: true, files, details });

function review(task, files, checks, overrides = {}) {
  const input = parseTaskWorkReportInput({ files, checks });
  const snapshot = [...new Set([...files, ...checks.flatMap(c => c.files)])].map(relativePath =>
    ({ relativePath, digest: "sha256:" + digest(relativePath), sizeBytes: 40, ...overrides[relativePath] }));
  const report = bindTaskWorkReport(input, { taskId: "task:1", attemptId: "attempt:1", digest,
    workspaceDigest: "sha256:" + digest("workspace"), files: snapshot });
  return creativeReviewGap(task, input, report, snapshot);
}

/** Keep the delivered bundle separate from the additional PNGs cited by the owner. */
function replayFixture() {
  const task = { ...assignment("Build a responsive browser game with a jump button."),
    scope: { workKind: "implementation", projectId: "project-1" } };
  const page = "output/index.html", files = [page, "output/game.js"];
  const input = parseTaskWorkReportInput({ files, checks: [
    visual("layout", [page, "wide.png", "phone.png"], "Both widths show the entire scene."),
    visual("interaction", [page, "wide.png", "jump.png"], "The dog jumps over a rock. region=40,30,90,100"),
  ] });
  const report = bindTaskWorkReport(input, { taskId: "task:1", attemptId: "attempt:1", digest,
    workspaceDigest: "sha256:" + digest("workspace"), files: [...files, "wide.png", "phone.png", "jump.png"].map(relativePath =>
      ({ relativePath, digest: "sha256:" + digest(relativePath) })) });
  const trial = (width, status, issues = []) => ({ width, status, issues, colors: 210, dominant: 350, edges: 144 });
  return { task, report, files, page, trial };
}

/** Verify Task instructions and evidence for creative deliverables. */
export async function verifyContract() {
  await assertContractCase("Task tool hints follow live provider choices without starting servers or forwarding server metadata", async () => {
    const task = assignment("Create a Blender turtle and playtest in a browser");
    const settings = { connections: [], bundledServers: [
      { id: "bundled:3d-creation", enabled: true }, { id: "bundled:playwright", enabled: true },
      { id: "bundled:audio-creation", enabled: true }] };
    const guide = () => taskToolGuide(task, async () => settings);
    const first = await guide();
    assert.deepEqual(first, [
      { component: "browser-automation", provider: "builtin", connectionId: "bundled:playwright" },
      { component: "3d-creation", provider: "builtin", connectionId: "bundled:3d-creation" }]);
    const prompt = taskTools => taskEngineeringGuidance({ ...task, taskTools, engineering: { enabled: false } }).join("\n");
    assert.match(prompt(first), /TASK TOOLS.*mcp_tools.*mcp_call/u);
    assert.match(prompt(first), /distinct filename.*unchanged captures.*Recheck changed files and uncertain results/u);
    assert.match(prompt(first), /scene_preview/u);
    settings.componentProviders = { "3d-creation": "custom" };
    assert.deepEqual((await guide()).at(-1), { component: "3d-creation", provider: "unavailable" });
    settings.connections.push({ id: "custom", enabled: true, revision: 4, discovery: {
      name: "DO_NOT_INCLUDE", tools: 3, capabilities: { tools: true } } });
    const updated = await guide();
    assert.deepEqual(updated.at(-1), { component: "3d-creation", connectionId: "custom", provider: "selected", revision: 4 });
    assert.doesNotMatch(prompt(updated), /DO_NOT_INCLUDE|scene_preview|bundled:3d-creation/u);
    assert.match(prompt(updated), /creative-3d/u);
    settings.connections[0].enabled = false;
    assert.equal((await guide()).at(-1).provider, "unavailable");
    assert.deepEqual(await taskToolGuide(task, async () => { throw new Error("settings offline"); }), []);
    let loads = 0;
    for (const other of [assignment("Fix database connection"), assignment("Make a 3D model", [], { remoteExecution: {} }),
      assignment("Inspect a browser screenshot", [], { artifactPolicy: "evidenceOnly" })]) {
      assert.deepEqual(await taskToolGuide(other, async () => { loads++; return settings; }), []);
    }
    assert.equal(loads, 0);
    const code = assignment("Refactor the quiz app and verify with Playwright", [], { artifactPolicy: "workspaceChanges" });
    assert.deepEqual((await taskToolGuide(code, async () => settings)).map(t => t.component),
      ["code-navigation", "browser-automation"]);
  });

  await assertContractCase("the Task and the owner get the same subject-specific instructions with coding preferences off", () => {
    const brief = ["Use Blender for the turtle. Use Three.js for the lake."];
    const task = assignment("Rig the turtle from the attached image with physics", brief);
    const prompt = taskEngineeringGuidance({ ...task, engineering: { enabled: false } }, [], true).join("\n");
    assert.match(prompt, /Blender/u);
    assert.doesNotMatch(prompt, /"tool":"Three.js"|ENGINEERING \|/u);
    assert.match(prompt, /baked simulation/u);
    assert.match(prompt, /scene_preview/u);
    const repair = creativeReviewGap(task);
    for (const key of ["creative-3d", "creative-reference", "creative-motion", "creative-tools"]) {
      assert.ok(prompt.includes(key) && repair.includes(key), key);
    }
    const helper = creativeTaskGuidance(task, [], true).join("\n");
    assert.match(helper, /creative-motion/u);
    assert.doesNotMatch(helper, /notify_completion/u);
    const changed = assignment("Refine the turtle model", [...brief, "Use Godot instead of Blender for turtles."]);
    assert.deepEqual(changed.creativeRequirements.map(r => [r.tool, r.mode]), [["Godot", "require"], ["Blender", "avoid"]]);
    const model = ["output/turtle.glb"];
    assert.equal(review(changed, model, [check("3d", model, "The shell and legs connect in all views."),
      check("tools", model, "Edited the model in Godot and avoided Blender as requested.")]), undefined);
  });

  await assertContractCase("a clarification adds specialist checks to both a retained answer and its completion", () => {
    const base = assignment("Refine the turtle model");
    const feedback = "Rig it and compare with the reference image. Use Blender.";
    const task = { ...base, ...taskCreativeContext(base, [], feedback) };
    assert.ok(!JSON.stringify(task).includes(feedback));
    for (const key of ["creative-motion", "creative-reference", "creative-tools"]) {
      assert.ok(taskEngineeringGuidance(task, [feedback], true).join("\n").includes(key));
      assert.ok(creativeReviewGap(task).includes(key));
    }
  });

  await assertContractCase("PM-125: silent 2D games keep browser checks without demanding excluded media", () => {
    const task = { ...assignment("Build a playable browser game with motion. Silent inline SVG. No remote assets, 3D or music."),
      scope: { workKind: "implementation" } };
    const page = "output/index.html", before = "walk.png", after = "jump.png";
    const sizes = { [before]: size(720, 480), [after]: size(720, 480) };
    const checks = [
      visual("layout", [page, before], "The path and tips fit the screen."),
      visual("interaction", [page, before, after], "Tapping Jump lifts the dog. region=40,30,90,100"),
      visual("motion", [page, before, after], "The dog rises above the path. region=40,30,90,100"),
    ];
    const guidance = creativeTaskGuidance(task, ["The project also has 3D animals and music."]).join("\n");
    assert.doesNotMatch(guidance, /creative-(?:3d|audio|integration)|scene_preview|audio_preview/u);
    assert.match(guidance, /visual-motion/u);
    assert.equal(review(task, [page], checks, sizes), undefined);
    assert.match(review(task, [page], checks.slice(0, 2), sizes), /visual-motion/u);
    const actual = review(task, [page, "output/rain.wav", "output/dog.glb"], checks, sizes);
    assert.match(actual, /creative-3d/u);
    assert.match(actual, /creative-audio/u);
    const base = assignment("Refine the game.");
    const exclusion = taskCreativeContext(base, [], "Use inline SVG. No online assets, 3D or audio.");
    assert.deepEqual(exclusion.creativeKinds, []);
    const changed = { ...task, ...taskCreativeContext(task, [], "Add dog sounds. Use Blender to model a separate toy.") };
    for (const key of ["creative-3d", "creative-audio", "creative-tools"]) {
      assert.ok(creativeTaskGuidance(changed).join("\n").includes(key));
      assert.ok(review(changed, [page], checks, sizes).includes(key));
    }
  });

  await assertContractCase("a pond design handoff carries model requirements without demanding final production", () => {
    const brief = ["Use Blender for the fish. Use Three.js for the pond."];
    const task = assignment("Design pond and fish workflow", brief, {
      acceptanceCriteria: ["Produce a saved scene design and implementation plan for an interactive 3D pond.",
        "Record Blender for all fish and Three.js for integration in later Tasks.",
        "Specify verified .blend source in Output, GLB exports and model preview images; require inspection and export of the same revision."],
      evidenceRequirements: ["Saved design and plan artifact paths, plus tool availability findings."],
    });
    const prompt = creativeTaskGuidance(task).join("\n");
    assert.match(prompt, /DESIGN HANDOFF.*future checks/su);
    assert.match(prompt, /Blender/u);
    assert.doesNotMatch(prompt, /creative-3d|creative-integration|scene_export/u);
    const docs = ["output/plan.md", "output/tokens.json"];
    const plan = check("plan", docs, "Confirmed design, plan and tool requirements.");
    assert.equal(review(task, docs, [plan]), undefined);
    const mockup = { ...check("design", [], "Compared the two native screens at revision 1."), name: "Saved design mockup review" };
    assert.match(review(task, docs, [plan, mockup]), /Saved design mockup review.*checks\[\]\.files/u);
    assert.equal(review(task, docs, [plan, { ...mockup, required: false }]), undefined);
    assert.equal(review(task, docs, [plan, { ...mockup, files: [docs[0]] }]), undefined);
    assert.match(prompt, /revision, screens and observations/u);
    assert.equal(sceneEvidencePolicy(task, [], docs), undefined);
    assert.match(review(task, [...docs, "output/mockup.png"], [plan]), /creative-art/u);
    assert.match(review(task, [...docs, "output/fish.glb"], []), /creative-3d/u);
    const mixed = assignment("Design and implement the fish in Blender", brief, {
      acceptanceCriteria: [...task.executionContract.acceptanceCriteria, "Build the playable pond."] });
    assert.match(review(mixed, docs, []), /creative-3d/u);
    assert.match(creativeTaskGuidance(assignment("Model the koi", brief)).join("\n"), /Blender/u);
  });

  await assertContractCase("Blender authoring needs the named source and measured observations for the current outputs", () => {
    const task = assignment("Refine the turtle flippers", ["Create a turtle in Blender."]);
    const files = ["output/turtle.glb", "output/turtle.blend"];
    const model = check("3d", files, "Front and top views show the flippers seated against the shell.");
    const tools = check("tools", [files[1]], "Reopened the Blender source and verified the editable flippers.");
    assert.equal(review(task, files, [model, tools]), undefined);
    const viewers = ["output/index.html", "output/three-d/export/index.html"];
    const submitted = [...files, ...viewers];
    const incomplete = review(task, submitted, [{ ...model, files: [...files, viewers[0]] }, tools]);
    assert.match(incomplete, /creative-3d is missing 1 .*output\/three-d\/export\/index\.html/u);
    assert.doesNotMatch(incomplete, /"output\/index\.html"/u);
    assert.match(incomplete, /Never commit output\//u);
    assert.equal(review(task, submitted, [{ ...model, files: submitted }, tools]), undefined);
    assert.match(review(task, files.slice(0, 1), [model, tools]), /creative-tools/u, "source cited in check only");
    assert.match(review(task, files, [model, { ...tools, details: "Verified the source file." }]), /creative-tools/u);
    assert.match(review(task, files, [{ ...model, files: ["old.glb"] }, tools]), /creative-3d/u);
    assert.match(review(task, files, [model, tools], { [files[1]]: { invalidMedia: true } }), /format/u);
    assert.match(review(task, files, [model, tools], { [files[0]]: { sizeBytes: 0 } }), /empty/u);
    for (const change of [{ required: false }, { outcome: "failed" }, { outcome: "inconclusive" },
      { outcome: "notRun" }, { files: [] }, { details: "Looks good." }]) {
      assert.match(review(task, files, [{ ...model, ...change }, tools]), /creative-3d/u);
    }
  });

  await assertContractCase("tool scope follows the authored subject when a playable project includes several assets", () => {
    const brief = ["Create a small interactive Aquarium with a swimming fish, a turtle modeled in Blender and a switch to turn the tank light on and off."];
    const turtle = assignment("Create the 3D turtle", brief);
    assert.equal(sceneEvidencePolicy(turtle)?.blender, true);
    assert.equal(assignment("Create the swimming fish for the Aquarium", brief).creativeRequirements, undefined);
    const pond = assignment("Create Sora and the minnows for the playable pond", [
      "Make a small interactive Koi Pond with a koi named Sora and a school of minnows. Use Blender for the fish and Three.js for the pond.",
    ]);
    assert.equal(sceneEvidencePolicy(pond, [], ["output/model.glb"])?.blender, true);
    const reuse = assignment("Create a playable viewer for the supplied turtle model", brief);
    assert.equal(sceneEvidencePolicy(reuse, [], ["output/turtle.glb", "output/index.html"]), undefined);
  });

  await assertContractCase("a private integration can load an existing Blender asset without creating another source", () => {
    const task = assignment("Integrate the existing Blender turtle into a Three.js game", ["Use Blender for the turtle."]);
    const files = ["output/index.html"];
    assert.equal(sceneEvidencePolicy(task, [], files), undefined);
    const combined = assignment("Use the 3D Creation MCP to create a model for the playable viewer");
    assert.equal(sceneEvidencePolicy(combined, [], ["output/model.glb"])?.required, true);
    assert.equal(sceneEvidencePolicy({ ...combined, taskTools: [{ component: "3d-creation", provider: "selected" }] })?.providerConflict, true);
    const batch = assignment("Refine both fish models");
    const scoped = sceneEvidencePolicy({ ...batch, creativeRequirements: [
      { tool: "Blender", mode: "require", scope: "fish" }, { tool: "Blender", mode: "avoid", scope: "koi" },
    ] });
    assert.equal(scoped.blender, true);
    assert.equal(scoped.avoidBlender, false);
    const managed = "output/three-d/70482113-9a65-4120-8493-bcb980caa116/scene.glb";
    assert.equal(sceneEvidencePolicy(task, [], [managed])?.blender, true);
    const checks = [check("tools", files, "Loaded the export of the existing Blender model."),
      check("3d", files, "Looked around the model with the camera and checked the shell and flippers.")];
    assert.match(review(task, files, checks), /creative-integration/u);
    const observations = [...checks, check("integration", files, "Walked past the turtle at 60 fps and tested orbit controls.")];
    assert.match(review(task, files, observations), /visual-layout/u);
    const png = ".playwright-mcp/turtle.png";
    assert.equal(review(task, files, [...observations,
      visual("layout", [...files, png], "The turtle fits in view."), visual("interaction", [...files, png, "after.png"], "Orbiting moved the camera around the turtle. region=50,80,220,300")],
      { [png]: size(1280, 720), "after.png": size(1280, 720) }), undefined);
  });

  await assertContractCase("Exact dependency integration retains managed scene proof without a new authoring assignment", () => {
    const folder = "output/three-d/70482113-9a65-4120-8493-bcb980caa116/";
    const files = ["output/index.html", ...["scene.blend", "model.glb", "scene.json", "render.png"].map(name => folder + name)];
    const task = { ...assignment("Build the whole private experience. Use the exact inspected Blender characters from TASK-PREVIOUS. " +
      "Keep original paths, sources and recipes. Animate the characters at runtime.", ["Use Blender for the characters."], {
        acceptanceCriteria: ["The playable game loads the exact revision of each GLB. Retain the verified .blend and recipe."],
        evidenceRequirements: ["Compare production GLB hashes against TASK-PREVIOUS. Use only the inspected export."],
      }), dependencyWorkItemIds: ["task:previous"] };
    const policy = (extra = [], paths = files) => sceneEvidencePolicy(task, extra, paths);
    assert.equal(policy().integrationOnly, true);
    assert.equal(policy().blender, true, "the editable source still requires verification");
    assert.equal(policy([], ["output/index.html", "output/copy.glb"]).integrationOnly, undefined);
    assert.equal(sceneEvidencePolicy({ ...task, dependencyWorkItemIds: [] }, [], files).integrationOnly, undefined);
    for (const instruction of [
      "Sculpt a new character.", "Create a turtle.", "Build another model.", "Rig both characters.",
      "Edit the mesh.", "Use Blender to create a prop.", "Export the character again.",
    ]) assert.equal(policy([instruction]).integrationOnly, undefined, instruction);
    const guide = creativeTaskGuidance(task).join("\n");
    assert.match(guide, /original output\/three-d\/ paths in top-level files and the creative-3d/u);
    assert.match(guide, /scene\.blend, model\.glb, scene\.json, every recipe asset/u);
    assert.match(guide, /fresh inspected exports only for new, edited or unverified models/u);
    const incomplete = review(task, files, [check("3d", files.slice(1), "Inspected the model at each angle.")]);
    assert.match(incomplete, /creative-3d is missing 1 .*index\.html/u);
    assert.match(incomplete, /scene\.json, every recipe asset/u);
  });

  await assertContractCase("PM-125: overlap owner renders with independent work only on combined browser builds", () => {
    const brief = ["Use Blender for the model."];
    const task = { ...assignment("Create a 3D model in Blender and build an interactive browser game with tap controls.", brief),
      scope: { workKind: "implementation" } };
    const guide = (row, helper = false) => creativeTaskGuidance(row, [], helper).join("\n");
    assert.match(guide(task), /Overlap independent controls.*Keep MCP calls with the owner.*scene_status.*inspected models/u);
    assert.match(guide(task), /visual-interaction/u);
    assert.match(guide(task), /creative-3d/u);
    assert.doesNotMatch(guide(task, true), /Overlap independent controls/u);
    assert.doesNotMatch(guide({ ...task, taskTools: [{ component: "3d-creation", provider: "other" }] }), /Overlap independent controls/u);
    assert.doesNotMatch(guide(assignment("Make a 3D model in Blender.", brief)), /Overlap independent controls/u);
    const tracked = assignment("Build an interactive browser game with tap controls.", [], { artifactPolicy: "workspaceChanges", git: {} });
    assert.match(guide(tracked), /Test and cite those tracked paths/u);
    assert.doesNotMatch(guide(task), /cite those tracked paths/u);
  });

  await assertContractCase("PM-125: classify the assigned browser product across its objective, acceptance and evidence fields", () => {
    const packet = (workKind, outcome, acceptance, evidence, artifactPolicy = "workspaceChanges") => ({
      ...assignment(outcome, [], { artifactPolicy, acceptanceCriteria: [acceptance], evidenceRequirements: [evidence] }),
      scope: { workKind },
    });
    const dog = packet("implementation", "Implement walking through a meadow. Inspect the preview.",
      "Deliver the responsive gameplay build at output/index.html with tap input.", "Check movement in a desktop browser.", "projectOutput");
    const pond = packet("implementation", "Implement a feeding pond with existing assets.",
      "Private playable preview. Repeated taps lead to swimming fish.", "Verify the delivered Three.js runtime and take screenshots.");
    const aquarium = packet("implementation", "Finish the aquarium.",
      "An interactive viewer shows motion.", "Test the desktop build with keyboard in Chromium.");
    const quiz = packet("implementation", "Build a study quiz with selection feedback.",
      "Show the final score.", "Verify clicks and keyboard navigation in the browser.");
    const drawn = packet("implementation", "Build a self-contained static browser game with index.html. Original SVG/Canvas/code-drawn assets only: puppy, treats and park.",
      "Puppy follows taps and collects three treats.", "Check browser movement, replay and keyboard controls.", "projectOutput");
    for (const task of [dog, pond, aquarium, quiz, drawn]) {
      const initial = creativeTaskGuidance(task).join("\n");
      const repair = review(task, ["output/index.html"], []);
      for (const text of [initial, repair]) {
        assert.match(text, /visual-layout/u);
        assert.match(text, /visual-interaction/u);
        assert.match(text, /exact submitted path/u);
        if (task === quiz) assert.doesNotMatch(text, /visual-motion/u);
        else assert.match(text, /visual-motion/u);
      }
    }
    for (const task of [
      packet("implementation", "Build browser game assets only.",
        "Draw a puppy and treats.", "Check the drawings."),
      packet("implementation", "Assets only. The next Task will build the browser game.",
        "Provide an original illustration.", "Verify its size."),
      packet("implementation", "Deliver 3D models in Blender for later game integration.",
        "Fish motion in the Three.js scene.", "Provide a screenshot from the exported viewer.", "projectOutput"),
      packet("implementation", "Create an audio loop for an interactive browser game.",
        "Music loops during gameplay.", "Verify the sound effect in an audio editor."),
      packet("implementation", "Build a unit test for a browser quiz.",
        "Cover answer selection.", "Verify the test locally."),
      packet("test", "Create keyboard and click tests.", "Exercise quiz scores.", "Check the web build."),
    ]) assert.doesNotMatch(creativeTaskGuidance(task).join("\n"), /visual-(?:motion|interaction|layout)/u);
    for (const policy of ["workspaceChanges", "projectOutput"]) {
      const design = packet("design", "Create the saved screens for a quiz and pond.",
        "Designs show keyboard input, game motion and 3D fish.", "Record the screenshot of the mockup.", policy);
      assert.match(creativeTaskGuidance(design).join("\n"), /DESIGN HANDOFF/u);
      assert.equal(review(design, [], []), undefined);
      const notes = ["output/design-notes.md"];
      assert.match(review(design, notes, []), /handoff evidence/u);
      assert.equal(review(design, notes, [check("design", notes, "Inspected screen 2 of revision 4.")]), undefined);
    }
    const mixed = packet("design", "Design and implement a browser game.", "Deliver a playable experience.", "Verify the controls.");
    assert.match(creativeTaskGuidance(mixed).join("\n"), /visual-interaction/u);
  });

  await assertContractCase("PM-125: only a witnessed interaction at every assigned width earns a receipt bound to this submission", async () => {
    const { task, report, files, page, trial } = replayFixture();
    const original = structuredClone(report);
    assert.match(creativeTaskGuidance(task).join("\n"), /Private replay uses 1040 and 390 CSS px.*Preserve all requested devices/u);
    assert.doesNotMatch(creativeTaskGuidance(task, [], true).join("\n"), /Private replay uses/u);
    const rows = [trial(1040, "state"), trial(390, "pixels")];
    const play = async (root, entry, widths, bundle) => {
      assert.equal(root, "checkout");
      assert.equal(entry, page);
      assert.deepEqual(widths, [1040, 390]);
      assert.deepEqual(bundle.map(file => file.path), files, "screenshots cited only as evidence stay private");
      return rows;
    };
    const run = (current = task, bound = report) => checkSubmittedBrowser(current, bound, files, "checkout", digest, play);
    const result = await run(), [layout, interaction] = result.report.checks;
    assert.equal(result.replaced, report.checks[1].referenceId);
    assert.deepEqual(layout, report.checks[0]);
    assert.match(interaction.referenceId, /^playtest:v1:[0-9a-f]{64}$/u);
    assert.match(interaction.details, /observed a response.*1040px state, 390px pixels/u);
    assert.deepEqual(parseTaskWorkReport(result.report), result.report);
    assert.deepEqual(report, original, "the original submission is unchanged");
    const ref = async (...args) => (await run(...args)).report.checks[1].referenceId;
    assert.equal(await ref(), interaction.referenceId);
    assert.notEqual(await ref({ ...task, scope: { ...task.scope, projectId: "another" } }), interaction.referenceId);
    assert.notEqual(await ref(task, { ...report, attemptId: "attempt:2" }), interaction.referenceId);
    const changed = report.files.map(file => file.path.endsWith(".js") ? { ...file, digest: "sha256:" + digest("revised") } : file);
    assert.notEqual(await ref(task, { ...report, files: changed }), interaction.referenceId);
    rows[1] = trial(390, "state");
    assert.notEqual(await ref(), interaction.referenceId);
  });

  await assertContractCase("PM-125: replay respects provider choice, owner scope and incomplete browser observations", async () => {
    const { task, report, files, trial } = replayFixture();
    let calls = 0;
    const skip = (current, bound = report, paths = files) =>
      checkSubmittedBrowser(current, bound, paths, "checkout", digest, async () => { calls++; });
    for (const provider of ["selected", "unavailable"]) {
      const external = { ...task, taskTools: [{ component: "browser-automation", provider }] };
      assert.deepEqual(await skip(external), {});
      assert.doesNotMatch(creativeTaskGuidance(external).join("\n"), /Private replay uses/u);
    }
    assert.deepEqual(await skip(task, { ...report, reportOnly: true }), {});
    assert.deepEqual(await skip(task, { ...report, checks: [report.checks[0], { ...report.checks[1], outcome: "failed" }] }), {});
    assert.deepEqual(await skip(task, report, ["output/unrelated.html"]), {});
    const otherLayout = { ...report.checks[0], files: ["output/menu.html", "wide.png", "phone.png"] };
    assert.deepEqual(await skip(task, { ...report, checks: [otherLayout, report.checks[1]] }, [...files, "output/menu.html"]),
      {}, "layout and interaction must cite the same submitted page");
    assert.deepEqual(await skip({ ...task, outcomeRef: "Playtest an existing browser game" }), {});
    assert.equal(calls, 0);
    const run = play => checkSubmittedBrowser(task, report, files, "checkout", digest, play);
    for (const rows of [undefined, [trial(1040, "state")], [trial(390, "state"), trial(1040, "pixels")]]) {
      assert.deepEqual(await run(async () => rows), {}, "partial or mismatched viewport results grant nothing");
    }
    assert.deepEqual(await run(async () => { throw new Error("offline"); }), {});
    for (const status of ["missing", "external", "untested", "unconfirmed"]) {
      const rows = [trial(1040, "state"), trial(390, status)];
      const result = await run(async () => rows);
      assert.equal(result.gap, undefined);
      assert.equal(result.report.checks[1].referenceId, report.checks[1].referenceId);
      assert.match(result.report.checks[1].details, /inconclusive/u);
    }
    const phone = { ...task, outcomeRef: "Build a phone-only browser game with tap controls" };
    let requested;
    await checkSubmittedBrowser(phone, report, files, "checkout", digest, async (_root, _entry, widths) => { requested = widths; });
    assert.deepEqual(requested, [390]);
    assert.match(creativeTaskGuidance(phone).join("\n"), /Private replay uses 390 CSS px/u);
    const desktop = { ...task, outcomeRef: "Build a desktop-only browser game with keyboard controls" };
    assert.match(creativeTaskGuidance(desktop).join("\n"), /Private replay uses 1040 CSS px/u);
  });

  await assertContractCase("A generic click or ambient motion cannot prove the assigned interaction across views", async () => {
    const { task, report, files, trial } = replayFixture();
    const scenarios = {
      quiz: ["Build Quick Maths, a math practice quiz with three questions, instant feedback, a final score and a retry button.",
        ["quiz-feedback", "quiz-score", "quiz-retry"], [/correct/u, /final score/u, /Reset answers/u]],
      dog: ["Make Dog Walk, a tiny game where a puppy follows my taps, collects three treats and can play again.",
        ["dog-movement", "dog-collect", "dog-replay"], [/puppy toward/u, /third treat/u, /Play again/u]],
      aquarium: ["Create a small interactive Aquarium with a swimming fish, a turtle modeled in Blender and a switch to turn the tank light on and off.",
        ["aquarium-swim", "aquarium-turtle", "aquarium-light"], [/fish swims/u, /turtle visible/u, /back on/u]],
      koi: ["Make a small interactive Koi Pond with a koi named Sora and a school of minnows. Use Blender for the fish and Three.js for the pond. Let me tap the water to feed them.",
        ["koi-school", "koi-feed", "koi-approach"], [/the koi/u, /food at/u, /toward the food/u]],
    };
    const run = async (brief, rows, expected) => {
      const current = { ...task, outcomeRef: "Build a responsive browser game. " + brief };
      let intent;
      const result = await checkSubmittedBrowser(current, report, files, "checkout", digest, async (...args) => {
        intent = args[4];
        return rows;
      });
      assert.deepEqual(intent, expected && { scenario: expected, taskId: report.taskId });
      return result;
    };
    const desktop = trial(1040, "state"), phone = trial(390, "pixels");
    for (const [scenario, [brief, ids, corrections]] of Object.entries(scenarios)) {
      const features = ids.map(id => ({ id, status: "passed" }));
      const rows = [desktop, phone].map(row => ({ ...row, features }));
      const proved = await run(brief, rows, scenario);
      assert.match(proved.report.checks[1].referenceId, /^playtest:v1:/u);
      assert.deepEqual(parseTaskWorkReport(proved.report), proved.report);
      if (scenario === "koi") {
        for (const alternate of [brief.replace("Sora", "Kai"), brief.replace(" named Sora", "")]) {
          const result = await run(alternate, rows, "koi");
          assert.match(result.report.checks[1].referenceId, /^playtest:v1:/u);
        }
      }
      const server = rows.map(row => ({ ...row, serverDigest: digest("server") }));
      const live = await run(brief, server, scenario);
      assert.match(live.report.checks[1].referenceId, /^playtest:v1:/u);
      assert.notEqual(live.report.checks[1].referenceId, proved.report.checks[1].referenceId);
      assert.deepEqual(await run(brief, [server[0], rows[1]], scenario), {});
      assert.deepEqual(await run(brief, [server[0], { ...server[1], serverDigest: digest("other") }], scenario), {});
      for (const partial of [undefined, features.slice(1), [features[0], features[0], features[2]],
        ...["unsupported", "inconclusive"].map(status => [{ ...features[0], status }, ...features.slice(1)])]) {
        const unknown = await run(brief, [rows[0], { ...phone, features: partial }], scenario);
        assert.equal(unknown.gap, undefined);
        assert.equal(unknown.report.checks[1].referenceId, report.checks[1].referenceId);
        assert.match(unknown.report.checks[1].details, /inconclusive/u);
      }
      const unconfirmed = { ...rows[1], status: "unconfirmed" };
      const uncertain = await run(brief, [rows[0], unconfirmed], scenario);
      assert.equal(uncertain.gap, undefined);
      assert.equal(uncertain.report.checks[1].referenceId, report.checks[1].referenceId);
      for (const [index, correction] of corrections.entries()) {
        const failed = features.map((step, i) => i === index ? { ...step, status: "failed" } : step);
        const issue = await run(brief, [rows[0], { ...phone, features: failed }], scenario);
        assert.match(issue.gap, correction);
        assert.deepEqual(await run(brief, [rows[0], { ...unconfirmed, features: failed }], scenario), issue);
        assert.match(issue.gap, /390px.*on this Task.*unaffected evidence/u);
        assert.equal(issue.report, undefined);
      }
    }
    for (const text of [
      scenarios.quiz[0].replace("three", "thirteen"), scenarios.dog[0].replace("three", "four"),
      scenarios.aquarium[0].replace("a turtle", "no turtle"), scenarios.koi[0].replace("a school of minnows", "no minnows"),
      scenarios.koi[0].replace("tap the water to feed them", "watch the pond"),
      scenarios.dog[0] + " " + scenarios.quiz[0], "Add a reset button to Quick Maths and Dog Walk.",
    ]) {
      const generic = await run(text, [desktop, phone], undefined);
      assert.match(generic.report.checks[1].referenceId, /^playtest:v1:/u);
    }
  });

  await assertContractCase("PM-125: visual review notes can explain style but cannot excuse broken gameplay", async () => {
    const { task, report, files, trial } = replayFixture();
    const run = (rows, bound = report) =>
      checkSubmittedBrowser(task, bound, files, "checkout", digest, async () => rows);
    const style = [trial(1040, "state", ["flat-scene"]), trial(390, "pixels", ["weak-hierarchy"])];
    assert.match((await run(style)).gap, /1040px flat-scene.*390px weak-hierarchy.*Art direction/u);
    const explained = { ...report, checks: [
      { ...report.checks[0], details: "Art direction: The brief specifies flat, monochrome paper cutouts." }, report.checks[1],
    ] };
    assert.match((await run(style, explained)).report.checks[1].referenceId, /^playtest:v1:/u);
    const blocked = await run([trial(1040, "error"), trial(390, "covered")], explained);
    assert.match(blocked.gap, /1040px uncaught browser error.*390px controls could not be reached/u);
    for (const issue of ["placeholder-copy", "broken-image", "blank-screen", "horizontal-overflow"]) {
      const result = await run([trial(1040, "state"), trial(390, "pixels", [issue])], explained);
      assert.ok(result.gap.includes("390px " + issue));
      assert.equal(result.report, undefined);
    }
  });

  await assertContractCase("PM-125: visual checks cite the submitted page together with the tested frames", () => {
    const page = "output/index.html", before = "before.png", after = "after.png";
    const sizes = { [before]: size(1280, 720), [after]: size(1280, 720) };
    const evidence = [
      visual("layout", [before, page], "The scoreboard fits the full screen."),
      visual("interaction", [page, before, "game.js", after], "Pressing Start opens the game board. region=1,5,43,62"),
    ];
    for (const artifactPolicy of ["workspaceChanges", "projectOutput"]) {
      const task = assignment("Build a browser game.", [], { artifactPolicy });
      assert.equal(review(task, [page], evidence, sizes), undefined);
      for (const other of [[], ["other.html"]]) {
        const wrong = { ...evidence[1], files: [before, ...other, after] };
        const correction = review(task, [page], [evidence[0], wrong], sizes);
        assert.match(correction, /visual-interaction/u);
        assert.doesNotMatch(correction, /visual-layout/u);
        assert.match(correction, /exact submitted path/u);
      }
    }
  });

  await assertContractCase("PM-125: browser builds repair only failed viewpoints, comparisons, controls or motion on the same Task", () => {
    const task = assignment("Build a responsive web app with animated buttons. Match the design.", [], { artifactPolicy: "workspaceChanges" });
    const desktop = ".playwright-mcp/desktop.png", phone = ".playwright-mcp/phone.png", next = ".playwright-mcp/next.png";
    const sizes = { [desktop]: size(1280, 720), [phone]: size(390, 850), [next]: size(1280, 720) };
    const checks = [
      visual("layout", [desktop, phone], "At 1280 and 390 the controls fit and images loaded."),
      visual("reference", [desktop], "Feed screen of Designs/app r2. Matched hierarchy and corrected label spacing."),
      visual("interaction", [desktop, next], "Tap opens the drawer and focuses its title. region=15,20,160,80, then it stays open."),
      visual("motion", [desktop, next], "The button changes position as the drawer opens. region=25,40,88,55"),
    ];
    const prompt = creativeTaskGuidance(task).join("\n");
    assert.match(prompt, /orchestra-browser/u);
    for (const row of checks) {
      assert.ok(prompt.includes(row.name));
      const correction = review(task, [], checks.filter(item => item !== row), sizes);
      assert.ok(correction.includes(row.name));
      assert.equal(checks.filter(item => correction.includes(item.name)).length, 1);
    }
    assert.equal(review(task, [], checks, sizes), undefined);
    for (const change of [
      { files: [desktop] }, { files: [desktop, phone] },
      { details: "Clicked and saw a new state." }, { details: "region=1,2,44,44" },
      { details: "Clicked into a new state. region=1279,9,90,30" },
      { details: "Clicked into a new state. region=0,0,1280,720" },
      { details: "Clicked into a new state. region=0,0,80,90,10" },
      { details: "Clicked into a new state. region=0,0,80,90.5" },
    ]) {
      const correction = review(task, [], checks.map(row => row.name === "visual-interaction" ? { ...row, ...change } : row), sizes);
      assert.match(correction, /visual-interaction.*region=/u);
      assert.doesNotMatch(correction, /visual-motion/u);
    }
    assert.match(review(task, [], checks, { ...sizes, [phone]: size(1280, 850) }), /visual-layout/u);
    assert.match(review(task, [], checks, { ...sizes, [next]: size(1280, 721) }), /visual-motion/u);
    assert.match(review(task, [], checks, { ...sizes, [next]: { ...sizes[next], digest: "sha256:" + digest(desktop) } }), /visual-motion/u);
    assert.match(review(task, [], checks, { ...sizes, [next]: { ...sizes[next], invalidMedia: true } }), /visual-motion/u);
    assert.match(review(task, [], checks, { ...sizes, [next]: {} }), /visual-motion/u);
    for (const change of [{ kind: undefined }, { outcome: "failed" }, { required: false }, { details: "OK" }, { files: [] }])
      assert.match(review(task, [], [{ ...checks[0], ...change }, ...checks.slice(1)], sizes), /visual-layout/u);
    for (const text of ["Create an audio loop for a browser game", "Build a unit test for a browser quiz",
      "Create an icon for a website", "Build a website design handoff. Planning only.", "Fix web page. No browser."])
      assert.doesNotMatch(creativeTaskGuidance(assignment(text)).join("\n"), /visual-layout/u);
    assert.match(creativeTaskGuidance(assignment("Create an audio loop for a browser game and build the browser game.")).join("\n"), /visual-interaction/u);
    assert.match(creativeTaskGuidance(assignment("Build a unit test for a browser quiz and playtest it.")).join("\n"), /visual-layout/u);
    assert.doesNotMatch(creativeTaskGuidance(assignment("Build a web app. Desktop only.")).join("\n"), /narrow/u);
    assert.doesNotMatch(creativeTaskGuidance(assignment("Draw a poster"), ["Build the whole website."]).join("\n"), /visual-layout/u);
    assert.match(review(assignment("Build a responsive web page"), [], [checks[0]], sizes), /Screenshots alone/u);
    assert.equal(review(assignment("Test a responsive web page"), [], [checks[0]], sizes), undefined);
    assert.match(review(assignment("Build a responsive web page"), ["output/view.png"], [checks[0]], sizes), /Screenshots alone/u);
    assert.doesNotMatch(creativeTaskGuidance(assignment("Build a website with reduced motion support.")).join("\n"), /visual-motion/u);
  });

  await assertContractCase("final exports, embedded media and committed game code all have a usable verification path", () => {
    for (const [brief, medium, file] of [
      ["Draw a poster", "art", "art.png"], ["Compose a song", "audio", "audio.wav"],
      ["Make a short film", "video", "video.mp4"], ["Create a quiz", "lesson", "index.html"],
      ["Create a field guide", "document", "index.html"], ["Create a pitch deck", "presentation", "index.html"],
      ["Build a dashboard", "dashboard", "index.html"], ["Make a report workflow", "workflow", "index.html"],
      ["Make a mounting plate", "cad", "part.stl"], ["Build a 3D boat", "3d", "boat.glb"],
    ]) {
      const task = assignment(brief);
      const files = ["output/" + file];
      assert.ok(creativeTaskGuidance(task).join("\n").includes("creative-" + medium), brief);
      assert.ok(review(task, files, []).includes("creative-" + medium), brief);
      assert.equal(review(task, files, [check(medium, files, "Opened the final " + file + " and checked the full output.")]), undefined, brief);
    }
    const deck = assignment("Create a slide deck with illustrations and narration");
    const files = ["output/talk.pptx"];
    const visuals = [check("art", files, "All illustrations fit their frames."), check("presentation", files, "All five slides fit at presentation size.")];
    assert.match(review(deck, files, visuals), /creative-audio/u);
    assert.equal(review(deck, files, [...visuals, check("audio", files, "Narration played without clipping on each slide.")]), undefined);
    const game = assignment("Fix the 3D turtle rig", [], { artifactPolicy: "workspaceChanges", git: {} });
    assert.match(review(game, [], []), /creative-motion/u);
    assert.equal(review(game, [], [check("3d", ["src/game.ts"], "Inspected the shell and limbs from three angles."),
      check("motion", ["src/game.ts"], "No detached limbs at either extreme of the swim cycle.")]), undefined);
  });

  await assertContractCase("generated pictures use their exact delivery paths and each still needs inspection", () => {
    const task = assignment("Draw a poster");
    const picture = "generated-images/image-00000000-0000-4000-8000-000000000001.png";
    const files = [picture, "output/print.png"];
    const inspected = paths => check("art", paths, "Inspected the final poster at full size and verified its transparent edges.");
    assert.match(creativeTaskGuidance(task).join("\n"), /generated-images\//u);
    assert.match(review(task, files, [inspected([files[1]])]), /creative-art/u);
    assert.match(review(task, files, [inspected([picture])]), /creative-art/u);
    assert.equal(review(task, files, [inspected(files)]), undefined);
    assert.match(review(task, files, [inspected(files)], { [picture]: { invalidMedia: true } }), /invalid|format/u);
    const unrelated = ["generated-images/draft.png"];
    assert.match(review(task, unrelated, [inspected(unrelated)]), /creative-art/u);
    assert.match(review(assignment("Build a 3D boat"), [picture], [check("3d", [picture], "Viewed a boat drawing.")]), /creative-3d/u);
  });

  await assertContractCase("unexpected media is checked, unrelated Tasks and report-only investigations are left alone", () => {
    assert.match(review(assignment("Finish the deliverable"), ["output/movie.mp4"], []), /creative-video/u);
    for (const task of [assignment("Fix the video playback controls"), assignment("Change the file upload component"),
      assignment("Research the 3D model", [], { artifactPolicy: "evidenceOnly" }),
      assignment("Check the 3D scene", [], { action: "verifyPreview" }),
      assignment("Review the animation rig", [], { reviewTask: { kind: "consolidatedReview" } })]) {
      assert.deepEqual(creativeTaskGuidance(task), []);
      assert.equal(creativeReviewGap(task), undefined);
    }
  });
}
