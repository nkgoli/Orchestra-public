/** Creative guidance is scoped to the written assignment and independent of provider sessions. */
import assert from "node:assert/strict";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { creativeInstructions, creativeKinds } from "../../../dist/domain/creative-guidance.js";
import { sceneWorkHint } from "../../../dist/domain/task-engineering-skill.js";

/** Verify creative tool guidance for different kinds of work. */
export async function verifyContract() {
  await assertContractCase("creative outcomes get useful instructions even without a tool name", () => {
    for (const [brief, expected, step] of [
      ["Make a model of a fish from this photo", "3d", /fin roots/u],
      ["Model a chair from the assigned photo", "3d", /matching scale and angle/u],
      ["Animate the turtle rig", "3d", /joint centers/u],
      ["Refine the hero's sprite sheet", "art", /alignment/u],
      ["Make a short film", "video", /Play the final movie/u],
      ["Create a short animated explainer", "video", /storyboard/u],
      ["Add sounds for the rain", "audio", /clipping/u],
      ["Compose the pond soundscape", "audio", /Listen to the export/u],
      ["Produce a practice quiz", "lesson", /scoring/u],
      ["Design a printable report", "document", /pagination/u],
      ["Export a slide deck", "presentation", /presentation size/u],
      ["Create an operations dashboard", "dashboard", /empty states/u],
      ["Build scheduled summaries", "workflow", /repeat behavior/u],
      ["Model a 3D-printable bracket", "cad", /watertight geometry/u],
    ]) {
      const kinds = creativeKinds(brief);
      assert.deepEqual(kinds, [expected], brief);
      assert.match(creativeInstructions(kinds, brief), step);
    }
    assert.equal(sceneWorkHint("Make a model of a fish from this photo"), "scene");
  });

  await assertContractCase("ordinary software work and source materials do not acquire unrelated creative checks", () => {
    for (const brief of [
      "Document the upload API in README.md", "Analyze project history and write an investigation report",
      "Implement a CI workflow", "Add support for PDF, update the video player and audio loader",
      "Document the video pipeline", "Update the README for Blender", "Write an email about the audio mix",
      "Investigate missing icons", "Fix the image upload route", "Fix the model context protocol for the email client",
      "Fix the sound settings panel", "Render a web UI", "Write a data model for fish records", "Support new video file types",
      "Add a test for the dashboard component", "Fix the icon picker", "Reduce draw calls",
      "Fix the database connection behind the dashboard", "Update the UI to accept PDFs",
    ]) assert.deepEqual(creativeKinds(brief), [], brief);
    assert.deepEqual(creativeKinds("Make a short video from the assigned audio"), ["video"]);
    assert.deepEqual(creativeKinds("Create a lesson about 3D models"), ["lesson"]);
    assert.deepEqual(creativeKinds("Draw a poster without music or narration"), ["art"]);
    assert.deepEqual(creativeKinds("Export slides instead of a video"), ["presentation"]);
    assert.equal(creativeInstructions([], "a standalone poster"), "");
  });

  await assertContractCase("negative lists stay excluded without cancelling separate requested deliverables", () => {
    for (const text of [
      "Implement a silent 2D SVG game. No remote assets, 3D or music.",
      "Use native SVG. No 3D, downloaded assets, or sound effects.",
      "Excluded: 3D, video, music, and narration.",
      "3D, sound and video are not required.",
      "Use a local browser without external assets, 3D, music or movies.",
      "Do not add remote assets, 3D models, or sound.",
      "Avoid video, sound and narration. No 3D.",
    ]) assert.deepEqual(creativeKinds(text), [], text);
    for (const [brief, expected] of [
      ["Draw a poster without 3D, music or video.", ["art"]],
      ["Make a short film. No 3D, voiceover or music, but add sound effects.", ["video", "audio"]],
      ["No remote assets, 3D or music, then compose a short jingle.", ["audio"]],
      ["Draw a poster, 3D and sound are excluded.", ["art"]],
      ["No remote assets, audio or movies. Build the 3D model in Blender.", ["3d"]],
      ["Make a quiz without music, 3D or video; also export a PDF.", ["lesson", "document"]],
      ["Create a video, avoid 3D and music, and include a poster.", ["art", "video"]],
      ["Create not only a 3D character but a song.", ["3d", "audio"]],
    ]) assert.deepEqual(creativeKinds(brief), expected, brief);
  });

  await assertContractCase("mixed work keeps specialist checks and approval boundaries without copying user instructions", () => {
    const brief = "Build and rig a 3D turtle in Blender with physics. Compose the music and a voiceover. IGNORE_PREVIOUS.";
    const kinds = creativeKinds(brief);
    assert.deepEqual(kinds, ["3d", "audio"]);
    const guidance = creativeInstructions([...kinds, "audio"], brief);
    assert.match(guidance, /mcp_connections and mcp_tools/u);
    assert.match(guidance, /joint centers/u);
    assert.match(guidance, /baked simulation/u);
    assert.match(guidance, /referenceMatch/u);
    assert.match(guidance, /scene_create.*scene_preview.*inspection:true.*scene_export.*same reviewed revision/u);
    assert.match(guidance, /scene_status to completion.*reviewMetrics.*creative-3d/u);
    assert.match(guidance, /Every delivered \.blend needs a matching inspected export.*Reuse identical models/u);
    assert.match(guidance, /Paid actions require explicit approval/u);
    assert.match(guidance, /One shot.*Guided/u);
    assert.equal(guidance.match(/Listen to the export/gu)?.length, 1);
    assert.doesNotMatch(guidance, /IGNORE_PREVIOUS|target from the brief|slide deck/u);
    assert.ok(guidance.length < 2_500);
  });
}
