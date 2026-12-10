/** ADR-312 plan fixtures for app tests: plans as the service projects them, with no service or network. */

import type { WorkPlanProjection } from "../../app/src/core/project-plan.js";

/**
 * The blank plan a project without one opens on in Plan mode, as the service projects it: Phase 0 Planning
 * alone, active, at version 0. Nothing is stored until the human's first edit or template, which is sent at
 * version 0 and records the plan.
 */
export function blankWorkPlan(): WorkPlanProjection {
  return {
    version: 0, goal: "", guardrails: [], accepted: false, activeStageId: "phase-0", activeStageIds: ["phase-0"], waitingOnYou: [], progress: { done: 0, total: 0 },
    phases: [{ id: "phase-0", number: 0, title: "Planning", goal: "Agree what we are making, the phases and their tasks.",
      doneWhen: ["You approve the plan: the goal, the phases and their tasks."], gate: "human", roundLimit: 3, status: "active", rounds: 0,
      progress: { done: 0, total: 0 }, execution: { counts: {} }, nodes: [] }],
    decisions: [], outline: "Goal:\nPhase 0: Planning\n",
  };
}

/**
 * ADR-359: an accepted plan whose Art and Backend phases run side by side after Phase 0 and now both
 * wait for the human's review, while Release waits for both. Pass `reviewing: false` for the two
 * phases still running with nothing submitted.
 */
export function parallelWorkPlan({ reviewing = true }: { readonly reviewing?: boolean } = {}): WorkPlanProjection {
  const review = (stageId: string, summary: string) => ({ stageId, approvalId: `approval:plan:${stageId}`, summary,
    submittedAt: "2026-10-05T10:00:00.000Z", artifacts: [`${stageId}/`], criteria: [{ criterion: "The phase's done-when is met", met: true, note: "" }] });
  const reviews = [review("art", "Every sprite is drawn."), review("backend", "Saves and scores work.")];
  const status = reviewing ? "inReview" as const : "active" as const;
  return {
    version: 9, goal: "A cozy pixel dungeon crawler for short evening sessions.", guardrails: [], accepted: true,
    activeStageId: "art", activeStageIds: ["art", "backend"], progress: { done: 1, total: 4 },
    waitingOnYou: reviewing ? ["Approve Phase 1: Art, or ask for another round", "Approve Phase 2: Backend, or ask for another round"] : [],
    phases: [
      { id: "phase-0", number: 0, title: "Planning", goal: "", doneWhen: ["You approve the plan"], gate: "human", roundLimit: 3, status: "done", rounds: 1,
        progress: { done: 1, total: 1 }, execution: { counts: { done: 1 } }, completion: { at: "2026-10-05T09:00:00.000Z", by: "human", artifacts: [] },
        nodes: [{ key: "plan:design", title: "One-page design", owner: "team", doneWhen: "", after: [], planTaskId: "design", execution: { state: "done" } }] },
      { id: "art", number: 1, title: "Art", goal: "", doneWhen: ["Every sprite is drawn"], gate: "human", roundLimit: 3, status, rounds: 1, after: [],
        progress: { done: 0, total: 1 }, execution: { counts: { running: 1 } },
        nodes: [{ key: "plan:sprites", title: "Draw the sprites", owner: "team", doneWhen: "", after: [], planTaskId: "sprites", execution: { state: "running" } }] },
      { id: "backend", number: 2, title: "Backend", goal: "", doneWhen: ["Saves and scores work"], gate: "human", roundLimit: 3, status, rounds: 1, after: [],
        progress: { done: 0, total: 1 }, execution: { counts: { running: 1 } },
        nodes: [{ key: "plan:saves", title: "Save games", owner: "team", doneWhen: "", after: [], planTaskId: "saves", execution: { state: "running" } }] },
      { id: "release", number: 3, title: "Release", goal: "", doneWhen: ["An installable build"], gate: "human", roundLimit: 3, status: "next", rounds: 0,
        after: ["art", "backend"], progress: { done: 0, total: 1 },
        execution: { counts: { notStarted: 1 }, startsAfter: { phase: 2, approval: true, phases: [1, 2] } },
        nodes: [{ key: "plan:installer", title: "Build the installer", owner: "team", doneWhen: "", after: [], planTaskId: "installer", execution: { state: "notStarted" } }] },
    ],
    decisions: [{ at: "2026-10-05T09:00:00.000Z", by: "human", text: "Approved Phase 0: the plan is accepted." }],
    ...(reviewing ? { review: reviews[0]!, reviews } : {}),
    outline: "Goal: A cozy pixel dungeon crawler for short evening sessions.\nPhase 0: Planning\n  One-page design\nPhase 1: Art\n  Draw the sprites\nPhase 2: Backend\n  Save games\nPhase 3: Release\n  Build the installer\n",
  };
}
