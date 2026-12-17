/**
 * ADR-405: where a project stands on its one flow, derived from its diagrams, designs and plan. A step's
 * state is what exists; Orchestra advances no step and gates none (PM-125), and the app formats the numbers
 * it is given (UI-157).
 */
import { PLANNING_STAGE_ID, projectPlanActiveStageIds, projectPlanReviews, type ProjectPlanStage, type ProjectPlanState } from "../domain/index.js";

export type WorkFlowStep = "mindmap" | "design" | "plan" | "code";

/** The newest mind map or design, by the name it is cited with and its title. */
export interface WorkFlowArtifact {
  readonly name: string;
  readonly title: string;
}

export interface WorkFlowProjection {
  /** The furthest step that holds work. */
  readonly current: WorkFlowStep;
  readonly mindmap: { readonly mindMaps: number; readonly latest?: WorkFlowArtifact };
  readonly design: { readonly designs: number; readonly screens: number; readonly readyScreens?: number; readonly latest?: WorkFlowArtifact };
  readonly plan: { readonly state: "notStarted" | "draft" | "inReview" | "accepted"; readonly phases: number };
  readonly code: { readonly state: "notStarted" | "building" | "inReview" | "done"; readonly phase?: { readonly position: number; readonly of: number; readonly title: string } };
}

/** The flow from the project's diagrams and designs, newest first as the work view lists them, and its recorded plan. */
export function projectWorkFlow(input: {
  readonly plan: ProjectPlanState | undefined;
  readonly diagrams: readonly { readonly name: string; readonly kind: string; readonly title: string }[];
  readonly designs: readonly { readonly name: string; readonly title: string; readonly screens: number; readonly pendingScreens?: readonly string[] }[];
}): WorkFlowProjection {
  const mindMaps = input.diagrams.filter(({ kind }) => kind === "mindmap");
  const newestMap = mindMaps[0];
  const newestDesign = input.designs[0];
  const mindmap = { mindMaps: mindMaps.length, ...(newestMap === undefined ? {} : { latest: artifact(newestMap) }) };
  const design = { designs: input.designs.length, screens: input.designs.reduce((total, { screens }) => total + screens, 0),
    ...(newestDesign === undefined ? {} : { latest: artifact(newestDesign),
      readyScreens: input.designs.reduce((total, item) => total + item.screens - (item.pendingScreens?.length ?? 0), 0) }) };
  const plan = flowPlan(input.plan);
  const code = flowCode(input.plan);
  const current: WorkFlowStep = code.state !== "notStarted" ? "code" : plan.state !== "notStarted" ? "plan" : design.designs > 0 ? "design" : "mindmap";
  return { current, mindmap, design, plan, code };
}

/** A plan recorded is a draft until Phase 0 waits for the human, and accepted once they approve it. */
function flowPlan(plan: ProjectPlanState | undefined): WorkFlowProjection["plan"] {
  if (plan === undefined) return { state: "notStarted", phases: 0 };
  const phases = buildPhases(plan).length;
  if (plan.acceptedAt !== undefined) return { state: "accepted", phases };
  return { state: projectPlanReviews(plan).some(({ stageId }) => stageId === PLANNING_STAGE_ID) ? "inReview" : "draft", phases };
}

/** The build starts when the plan is accepted: a phase waiting for the human first, else the first active one. */
function flowCode(plan: ProjectPlanState | undefined): WorkFlowProjection["code"] {
  if (plan?.acceptedAt === undefined) return { state: "notStarted" };
  const builds = buildPhases(plan);
  if (builds.every(({ completion }) => completion !== undefined)) return { state: "done" };
  const phase = (stageId: string) => {
    const position = builds.findIndex(({ id }) => id === stageId);
    return position < 0 ? {} : { phase: { position: position + 1, of: builds.length, title: builds[position]!.title } };
  };
  const review = projectPlanReviews(plan).find(({ stageId }) => stageId !== PLANNING_STAGE_ID);
  if (review !== undefined) return { state: "inReview", ...phase(review.stageId) };
  const active = projectPlanActiveStageIds(plan).find((stageId) => stageId !== PLANNING_STAGE_ID);
  return { state: "building", ...(active === undefined ? {} : phase(active)) };
}

/** The phases after Phase 0, which build what the plan agreed. */
function buildPhases(plan: ProjectPlanState): readonly ProjectPlanStage[] {
  return plan.stages.filter(({ id }) => id !== PLANNING_STAGE_ID);
}

function artifact({ name, title }: { readonly name: string; readonly title: string }): WorkFlowArtifact {
  return { name, title };
}
