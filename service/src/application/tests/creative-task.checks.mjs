/** FR-TOOL-004 / PM-125. Exercise the same observations on initial dispatch, handoff and completion. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { creativeTaskGuidance, creativeReviewGap, taskCreativeContext } from "../../../dist/application/creative-task.js";
import { creativeRequirements } from "../../../dist/domain/creative-requirements.js";
import { bindTaskWorkReport, parseTaskWorkReportInput } from "../../../dist/domain/task-work-report.js";
import { taskEngineeringGuidance } from "../../../dist/infrastructure/runtime/engineering-standards.js";

function assignment(outcomeRef, brief = [], contract = {}) {
  const task = { outcomeRef, executionContract: { action: "work", artifactPolicy: "projectOutput",
    acceptanceCriteria: [], evidenceRequirements: [], ...contract } };
  return { ...task, ...taskCreativeContext(task, creativeRequirements(brief)) };
}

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

/** Verify Task instructions and evidence for creative deliverables. */
export async function verifyContract() {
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

  await assertContractCase("Blender authoring needs the named source and measured observations for the current outputs", () => {
    const task = assignment("Refine the turtle flippers", ["Create a turtle in Blender."]);
    const files = ["output/turtle.glb", "output/turtle.blend"];
    const model = check("3d", files, "Front and top views show the flippers seated against the shell.");
    const tools = check("tools", [files[1]], "Reopened the Blender source and verified the editable flippers.");
    assert.equal(review(task, files, [model, tools]), undefined);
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

  await assertContractCase("a private integration can load an existing Blender asset without creating another source", () => {
    const task = assignment("Integrate the existing Blender turtle into a Three.js game", ["Use Blender for the turtle."]);
    const files = ["output/index.html"];
    const checks = [check("tools", files, "Loaded the export of the existing Blender model."),
      check("3d", files, "Looked around the model with the camera and checked the shell and flippers.")];
    assert.match(review(task, files, checks), /creative-integration/u);
    assert.equal(review(task, files, [...checks, check("integration", files, "Walked past the turtle at 60 fps and tested orbit controls.")]), undefined);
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
