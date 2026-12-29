/** Human-authored creative tool choices persist through unrelated Tasks and explicit corrections. */
import assert from "node:assert/strict";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { creativeRequirements, applicableCreativeRequirements } from "../../../dist/domain/creative-requirements.js";

/** Verify changes to the user’s tool requirements across Tasks. */
export async function verifyContract() {
  await assertContractCase("FR-TOOL-001: carry scoped 3D asset requirements without applying them to the whole game", () => {
    const requirements = creativeRequirements([
      "Use the 3D Creation MCP and Blender for the fish and turtles. Use Three.js for the water.",
      ...Array(70).fill("Continue to the next stage."),
    ]);
    const relevant = task => applicableCreativeRequirements(requirements, task).map(item => item.tool);
    assert.deepEqual(relevant("Refine the turtle shell"), ["3D Creation MCP", "Blender"]);
    assert.deepEqual(relevant("Model the fish fins"), ["3D Creation MCP", "Blender"]);
    assert.deepEqual(relevant("Render water ripples"), ["Three.js"]);
    assert.deepEqual(relevant("Record turtle audio"), []);
    assert.deepEqual(relevant("Fix the fish data model"), []);
    assert.deepEqual(relevant("Fix the save button"), []);
    assert.deepEqual(creativeRequirements(["Also create an editable turtle.blend for the game."]),
      [{ tool: "Blender", scope: "turtle", mode: "require" }]);
  });

  await assertContractCase("FR-TOOL-001: families, names and corrections survive follow-ups without leaking into unrelated work", () => {
    const messages = ["Use Blender for the fish and turtles. Use Three.js for the water.", "Kaede is a koi."];
    const relevant = (task, ...changes) => applicableCreativeRequirements(creativeRequirements([...messages, ...changes]), task)
      .map(item => item.tool + ":" + item.mode);
    for (const task of ["Model the koi", "Model the minnows", "Refine Kaede's fins", "Sculpt a terrapin"]) {
      assert.deepEqual(relevant(task), ["Blender:require"]);
    }
    assert.deepEqual(relevant("Render water ripples"), ["Three.js:require"]);
    for (const task of ["Fix the fish database", "Update Kaede's login button", "Mix aquarium audio", "Model a boat"]) {
      assert.deepEqual(relevant(task), []);
    }
    assert.deepEqual(relevant("Refine Kaede's fins", "Use Godot instead of Blender for koi."), ["Godot:require", "Blender:avoid"]);
    assert.deepEqual(relevant("Model the minnows", "Use Godot instead of Blender for koi."), ["Blender:require"]);
    assert.deepEqual(relevant("Rig Kaede", "Kaede is now a boat."), []);
    assert.deepEqual(relevant("Rig Kaede", "Kaede is no longer a koi."), []);
    assert.deepEqual(relevant("Rig Kaede", "Kaede is not a fish."), []);
    assert.deepEqual(relevant("Rig Kaede", "Kaede is ready."), ["Blender:require"]);
    assert.deepEqual(relevant("Rig Kaede", "Rename Kaede to Hana."), []);
    assert.deepEqual(relevant("Rig Hana", "Rename Kaede to Hana."), ["Blender:require"]);
    assert.deepEqual(relevant("Rig Hana", "Should we call the koi Hana?", "> Name the koi Hana."), []);
    assert.deepEqual(relevant("Rig Hana", "Name the koi Hana."), ["Blender:require"]);
    assert.deepEqual(relevant("Model the koi", "Blender is no longer required."), []);
    assert.deepEqual(applicableCreativeRequirements(creativeRequirements(["Use Blender for koi."]), "Model a minnow"), []);
  });

  await assertContractCase("FR-TOOL-001: revise or remove a direction without losing the remaining subjects", () => {
    const saved = creativeRequirements(["Create the fish and turtles in Blender.", "Use Godot instead of Blender for fish."]);
    assert.deepEqual(saved, [
      { tool: "Blender", scope: "turtle", mode: "require" },
      { tool: "Godot", scope: "fish", mode: "require" },
      { tool: "Blender", scope: "fish", mode: "avoid" },
    ]);
    const correction = creativeRequirements(["Use Blender for all models.", "Do not use Blender for the turtles."]);
    assert.equal(applicableCreativeRequirements(correction, "Create turtle models")[0].mode, "avoid");
    assert.equal(applicableCreativeRequirements(correction, "Create 3D boat models")[0].mode, "require");
    assert.deepEqual(applicableCreativeRequirements(correction, "Create a data model for turtle records"), []);
    assert.deepEqual(applicableCreativeRequirements(correction, "Fix audio support in the game"), []);
    assert.deepEqual(creativeRequirements(["Use Blender for the turtles.", "Blender is no longer required."]), []);
    assert.deepEqual(creativeRequirements(["Avoid Blender.", "Use Three.js instead."]), [
      { tool: "Blender", scope: "3d", mode: "avoid" },
      { tool: "Three.js", scope: "3d", mode: "require" },
    ]);
    assert.deepEqual(creativeRequirements(["Use Blender for fish.", "Use Three.js instead."]),
      [{ tool: "Three.js", scope: "fish", mode: "require" }]);
  });

  await assertContractCase("FR-TOOL-001: retain distinct media directions and avoid accidental tool requirements", () => {
    const saved = creativeRequirements([
      "Use Kokoro for narration and FFmpeg for video. Use the Art Creation MCP for sprites.",
      "Use Studio Creation MCP for dashboards. Make a short video using HyperFrames.",
    ]);
    const relevant = task => applicableCreativeRequirements(saved, task).map(item => item.tool);
    assert.deepEqual(relevant("Rewrite the opening narration"), ["Kokoro"]);
    assert.deepEqual(relevant("Export the video"), ["FFmpeg", "HyperFrames"]);
    assert.deepEqual(relevant("Paint sprite animations"), ["2D Art Creation MCP"]);
    assert.deepEqual(relevant("Fix the sales dashboard"), ["Studio Creation MCP"]);
    assert.deepEqual(creativeRequirements([
      "Are we using Blender?", "I wonder if we need Unity.", "We may use Blender or Krita.",
      "Blender is installed.", "https://example.com/use-blender", "> Use Blender for fish.",
      "```\nUse FFmpeg\n```", "Use paid Tripo for the turtle.",
    ]), []);
  });

  await assertContractCase("FR-TOOL-001: keep older per-asset choices and narrow an earlier general requirement", () => {
    const history = ["Use Blender for the turtle.", ...Array.from("abcdefghijklmnopqrstuvwxyz", c => "Use Godot for prop" + c + ".")];
    assert.deepEqual(applicableCreativeRequirements(creativeRequirements(history), "Rig the turtle"),
      [{ tool: "Blender", scope: "turtle", mode: "require" }]);
    assert.deepEqual(creativeRequirements(["Use Blender.", "Only the turtle needs Blender."]),
      [{ tool: "Blender", scope: "turtle", mode: "require" }]);
    assert.deepEqual(creativeRequirements(["Use Blender and Godot."]).map(item => item.tool), ["Blender", "Godot"]);
  });

  await assertContractCase("FR-TOOL-001: retain general tool choices in related work even after short feedback", () => {
    const history = ["Use Blender for all 3D assets.", "Refine the shell."];
    const saved = creativeRequirements(history);
    const turtle = "Refine the turtle model";
    assert.deepEqual(applicableCreativeRequirements(saved, turtle), [{ tool: "Blender", scope: "3d", mode: "require" }]);
    assert.deepEqual(applicableCreativeRequirements(saved, "Update the turtle image upload component"), []);
    assert.deepEqual(creativeRequirements([...history, "Switch from Blender to Godot for turtles."]).slice(-2), [
      { tool: "Godot", scope: "turtle", mode: "require" },
      { tool: "Blender", scope: "turtle", mode: "avoid" },
    ]);
  });
}
