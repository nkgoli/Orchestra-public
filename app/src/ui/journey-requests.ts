/** Human-initiated project requests. A workflow choice is never a substitute for an approval. */
import type { WorkFlow } from "./flow-steps.js";
import { journeyProfile, type JourneyKind, type JourneyMode } from "./journey-profiles.js";
import { ONE_STEP } from "./project-journey.js";

const privateScope = "Submit Phase 0 and each later phase once when ready. Continue automatically without asking for routine reviews. "
  + "Keep the result private. Ask me only for decisions that unblock work or require explicit approval. "
  + "Do not publish, spend money, change permissions or take destructive actions without explicit approval. "
  + "Incorporate my feedback as it arrives and tell me which revision addresses it.";

/** One durable request for the whole outcome. The Manager decides assignments and follows plan gates. */
export function oneShotWords(description: string, kind: JourneyKind): string {
  const profile = journeyProfile(kind);
  return [
    description.trim(),
    "One shot · " + profile.label + ". Carry this brief through to a verified private result. "
      + "Save a project mind map of the goal, audience, constraints and key decisions. "
      + profile.design + " " + profile.details + " "
      + "Save the project plan. "
      + "Implement and verify as each prerequisite clears. "
      + profile.verify + " Share the result and any remaining limits. " + privateScope,
  ].join("\n\n");
}

/** Change future checkpoints in place without replaying the original request. */
export function changeModeWords(mode: JourneyMode): string {
  const common = "Keep current work, decisions and assignments. Don't restart or repeat completed steps. ";
  return mode === "oneShot"
    ? "Switch to One shot. " + common + "Continue the current brief from the next unfinished step. "
      + "Complete the relevant mind map, design, plan, implementation and verification. " + privateScope
    : "Switch to Guided. " + common + "Let current work reach a safe checkpoint. "
      + "Present each stage for my review and wait for my direction before starting the next stage.";
}

/** The same Design store can hold a storyboard, concept sheet, game scene or research outline. */
export function conceptWords(kind: JourneyKind, flow: WorkFlow, detail: boolean, instructions?: string): string {
  const profile = journeyProfile(kind);
  return [
    instructions?.trim(),
    flow.mindmap.latest && "Use Diagrams/" + flow.mindmap.latest.name + ".",
    detail && flow.design.latest && "Continue Designs/" + flow.design.latest.name + ".",
    detail ? profile.details : profile.design, ONE_STEP,
  ].filter(Boolean).join(" ");
}

/** Plan from the actual references without describing a non-screen artifact as a website. */
export function projectPlanWords(kind: JourneyKind, flow: WorkFlow, instructions?: string): string {
  const profile = journeyProfile(kind);
  return [
    instructions?.trim(), "Create the " + profile.stages[3].toLowerCase() + " with phases, tasks and acceptance checks.",
    flow.mindmap.latest && "Use Diagrams/" + flow.mindmap.latest.name + ".",
    flow.design.latest && "Use Designs/" + flow.design.latest.name + ".",
    "Include this verification in the plan:", profile.verify,
    "Submit Phase 0 for my approval and wait for me to start the work.",
  ].filter(Boolean).join(" ");
}
