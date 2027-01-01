/** ADR-311: the shared plan as the Agent reads it: phases with status and rounds, planned and filed tasks, and what waits on whom. Derived from committed state only. */
import { DEFAULT_PLAN_CRITERION, PLANNING_STAGE_ID, PROJECT_PLAYBOOKS, phaseReviewWait, projectPlanActiveStageIds, projectPlanOpenYouTasks, projectPlanPhaseLabel, projectPlanReviews, projectPlanRoundsSince, projectPlanStagePrerequisites,
  projectPlanStageStatus, projectPlaybook, projectPlaybookCatalog, type ProjectJiraItem, type ProjectJiraWorkListItem, type ProjectJiraProjection, type ProjectPlanStage,
  type ProjectPlanState, DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type AgentSessionKind } from "../domain/index.js";

// Only exact, shipped planning defaults are about the built-in approval step.
// Custom criteria, actual reviews, user decisions and the stored plan are immutable here.
const planningDefaults = new Set([DEFAULT_PLAN_CRITERION, ...PROJECT_PLAYBOOKS.flatMap(p =>
  p.phases[0]!.doneWhen.filter(line => line.startsWith("You approve the plan: ")))]);
/** Show the effective criteria for the current journey without rewriting the saved plan. */
export function visibleCriteria(stage: Pick<ProjectPlanStage, "id" | "doneWhen" | "explicitReview">, mode?: "oneShot" | "guided") {
  const [line] = stage.doneWhen;
  if (mode !== "oneShot" || stage.id !== PLANNING_STAGE_ID || stage.explicitReview ||
      stage.doneWhen.length !== 1 || !line || !planningDefaults.has(line)) return stage.doneWhen;
  return [line.replace("You approve the plan: ", "The plan covers ")];
}

/** Measures the serialized size, including JSON escaping. */
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** Phase boundaries follow product scope, including when the human returns with feedback. */
const PHASE_GUIDANCE = "After Phase 0, create a phase only for a new feature or a group of related features. Name what the user gains. For non-software projects, group work by requested deliverable. Keep investigations, fixes, tuning and verification with the feature they support. Reuse its active Task when possible.";

/** ADR-472: the same outcome rule governs both planning and direct delegation. */
export const MANAGER_TASK_OUTCOME_GUIDANCE = "Default to one Task per outcome. One subagent implements, verifies and submits it. Split only for independent deliverables, required independent review or a known runtime limit that prevents completion in one Task.";

const PLANNING_GUIDANCE = `${MANAGER_TASK_OUTCOME_GUIDANCE} ${PHASE_GUIDANCE}`;

// Use the same rule when drafting a plan and when working from one.
const ONE_SHOT_PLAN_GUIDANCE = "One shot: omit gate on routine stages. Never copy a default human gate from plan_read into an edit. "
  + "A human gate without explicitReview is the default. For QA, artistic review before completion or a chance to give feedback, "
  + "make a verified private preview available and continue automatically. Use doneWhen to check that the working result is accessible. "
  + "Never add a You task or require a reply for optional feedback. Only if the human explicitly requires approval or a pause, "
  + "or a binding rule requires human approval, use gate \"human\" on addStage or setGate \"human\" on an existing stage (including Phase 0). Supply the matching approvalBasis.";

/** The fixed guidance that turns the plan into rounds of work. */
export const MANAGER_PLAN_GUIDANCE = `Guided: work only the requested stage, submit it for human review or wait for the human before submitting an agent-gated stage. ${ONE_SHOT_PLAN_GUIDANCE} Work independent active phases in parallel. List only required predecessors in after ([] starts right after Phase 0). ${PLANNING_GUIDANCE} Before delegating, use plan_read if omitted guardrails, phases or Tasks could affect this work. For active phases use delegate_work(stageId, plus planTaskId for planned tasks). For authorized follow-ups to completed features, file a standalone Task without stageId or planTaskId. Use evidenceOnly for read-only investigations and checks. New work you file while its Tasks still run joins the current round. Have the builder test each done-when flow in Preview in the same Task and report browser checks with screenshots. For review, cite a verified single-Task static game's index.html in submit_stage artifacts. Otherwise cite 'Preview: what to play' only for the verified READY build, or exact media paths such as output/movie.mp4. If unavailable, report the gap. Screenshots of tests alone cannot satisfy delivery. File a separate test Task only if required. When a round's request ends, review it once against done-when. Combine changes in one fix Task (delegate_work with fixes) in the same round. No second review of the fix. Then file the next round or submit_stage when done-when is met or rounds run out. Add a You task (owner you, choices for options) only for required input. Resolve it before submission. In One shot, submit_stage advances routine phases immediately, including Phase 0. Report plan readiness honestly and leave approval recording to Orchestra. Explicit human approval, unmet criteria or unresolved You tasks require review. Never use a standalone Task to bypass a review, dependency or round limit.`;

/** Project flow follows the latest human choice on every wake-up. Gate decisions stay with the plan. */
export const MANAGER_FLOW_GUIDANCE = "New product or large goal: Mind map, Design, Plan, Code. Honor latest scope, order and current journeyMode across turns. Keep saved work when modes switch. "
  + "One shot (oneShot): omit gate for routine phases. Advance without step or theme prompts to a verified private preview. Ask only for blockers or required decisions. Never infer permission to spend or publish. "
  + "Guided (guided) or explicit single step: use their template, theme or feel and fill gaps yourself. Stop after the requested step. Wait for their next choice, even at agent gates. "
  + "Otherwise: offer three matching themes for screens. After map and designs ask_human whether to continue, with choices. End turn. On \"No answer in … Continue on your own judgement.\" go on. "
  + "Map people, features and constraints (diagram_write). Design: gameplay and art for games, storyboard for video, model views for 3D, outlines for reports. Use only fitting templates (design_from_template) and themes (design_theme_write). Multi-screen apps: Home first, then linked screens per flow in parallel, one design Task or helper each. "
  + "Plan with plan_edit (get_playbook is optional): phases only for new features. Investigations and fixes are Tasks. Tasks cite Designs/<name> screens and Diagrams/<name> branches. Minimal setup, parallel phases, required predecessors only in after, separate paths. Architecture, flowchart or sequence only as needed. submit_stage(phase-0) with map and designs. "
  + "Active phases: delegate_work(stageId), verify, submit_stage. Cite approved artifacts and milestone evidence. Apply feedback promptly, preserve unaffected work and recheck revisions.";

/** ADR-393: what plan_read and get_playbook tell the human session, which reads the plan while project coordination changes it. */
export const MANAGER_HUMAN_PLAN_GUIDANCE = "Project coordination drafts and changes the plan, starts it from a playbook and files each phase's work. "
  + "Answer the human from it; when they ask for a change, forward it with forward_to_project.";

/**
 * Rounds of a phase: the requests filed under it, every one for a finished phase and those since it started or was sent
 * back for the active one. ADR-326: a request filed while the round's Tasks still worked continues that round.
 */
export function projectPlanRounds(plan: ProjectPlanState, items: readonly ProjectJiraWorkListItem[], stageId: string): number {
  return new Set(roundWork(plan, items, stageId).filter(({ request }) => request?.continuesRound !== true)
    .map(({ request }) => request!.requestId)).size;
}

/** ADR-326: whether the phase's current round still has Tasks working; work filed now continues that round. */
export function projectPlanRoundOpen(plan: ProjectPlanState, items: readonly ProjectJiraWorkListItem[], stageId: string): boolean {
  return roundWork(plan, items, stageId).some(({ state }) => state !== "CLOSED" && state !== "CANCELLED");
}

/** The Tasks filed under a phase: every one for a phase not running, and those since it started or was sent back for an active one (ADR-359). */
function roundWork(plan: ProjectPlanState, items: readonly ProjectJiraWorkListItem[], stageId: string): readonly ProjectJiraWorkListItem[] {
  const since = projectPlanRoundsSince(plan, stageId);
  return items.filter(({ request }) => request?.stageId === stageId && (since === undefined || (request.filedAt ?? "") >= since));
}

/** Tasks filed under a phase that have not settled; a phase with any cannot be submitted (ADR-311 step 2). */
export function projectPlanOpenWork(items: readonly ProjectJiraItem[], stageId: string): number {
  return items.filter(({ request, state }) => request?.stageId === stageId && state !== "CLOSED" && state !== "CANCELLED").length;
}

/** What waits on the human, from the plan and its filed Tasks: a You task waits once the tasks it comes after are done. Empty when nothing does. */
export function projectPlanWaitingOnYou(plan: ProjectPlanState, items: readonly ProjectJiraWorkListItem[], mode?: "oneShot" | "guided"): readonly string[] {
  return [
    ...projectPlanReviews(plan).filter(review => !phaseReviewWait(plan, review, mode).immediate)
      .map(review => `Approve ${projectPlanPhaseLabel(plan, review.stageId)}, or ask for another round`),
    ...(plan.proposal === undefined ? [] : [`Accept or decline the change: ${plan.proposal.summary}`]),
    ...projectPlanOpenYouTasks(plan, items).map(task => task.choices === undefined ? `Your task: ${task.title}` : `Choose: ${task.title}`),
  ];
}

/** Artifacts pinned by finished phases, newest phase first. */
function pinnedArtifacts(plan: ProjectPlanState): readonly string[] {
  return [...plan.stages].reverse().flatMap(({ completion }) => completion?.artifacts ?? []);
}

/** ADR-359: the phases a phase comes after besides Phase 0, which every later phase waits for; none for Phase 0. */
export function projectPlanStageAfter(plan: ProjectPlanState, stageId: string): readonly string[] {
  return projectPlanStagePrerequisites(plan, stageId).filter(id => id !== plan.stages[0]?.id);
}

/** The Tasks filed under a phase, with the planned task each one files. */
function filed(items: readonly ProjectJiraItem[], stageId: string) {
  return items.filter(({ request }) => request?.stageId === stageId).map(item => ({
    id: item.id, version: item.version, title: item.title.slice(0, 80), state: item.state,
    ...(item.request?.planTaskId === undefined ? {} : { planTaskId: item.request.planTaskId }) }));
}

/** `plan_read`: the whole plan for the Agent, bounded to one tool reply. ADR-393: the human session reads it with its own guidance. */
export function managerPlanRead(plan: ProjectPlanState | undefined, jira: ProjectJiraProjection,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS, sessionKind?: AgentSessionKind, mode?: "oneShot" | "guided") {
  const human = sessionKind === "human";
  if (plan === undefined) {
    if (human) return { plan: null, guidance: `This project has no plan yet. ${MANAGER_HUMAN_PLAN_GUIDANCE}` };
    // ADR-405: the plan comes after the mind map and the designs, and builds what they show.
    return { plan: null, guidance: `This project has no plan. When the plan step is requested or reached, draft one with plan_edit(expectedVersion 0): a goal, phases after Phase 0 Planning, and planned tasks that cite the Designs/<name> artifacts and Diagrams/<name> branches they build, usually by adapting a playbook (get_playbook). ${PLANNING_GUIDANCE} Use submit_stage(phase-0) with the mind map and applicable designs unless asked for a draft only. ${ONE_SHOT_PLAN_GUIDANCE}` };
  }
  const result = {
    version: plan.version, goal: plan.goal, guardrails: plan.guardrails, accepted: plan.acceptedAt !== undefined,
    activeStageId: plan.activeStageId ?? null, activeStageIds: projectPlanActiveStageIds(plan),
    // The playbook a draft can switch from; changed means a switch loses edits, so confirm with the human first.
    ...(plan.playbook === undefined ? {} : { playbook: { id: plan.playbook.id, changed: plan.version > plan.playbook.version } }),
    phases: plan.stages.map((stage, index) => ({
      phase: index, id: stage.id, title: stage.title, status: projectPlanStageStatus(plan, stage.id), goal: stage.goal,
      // ADR-359: the phases it comes after; it runs alongside any phase it does not come after.
      ...(index === 0 ? {} : { after: projectPlanStageAfter(plan, stage.id) }),
      doneWhen: visibleCriteria(stage, projectPlanStageStatus(plan, stage.id) === "active" ? mode : undefined), gate: stage.gate, ...(stage.explicitReview ? { explicitReview: true } : {}),
      roundLimit: stage.roundLimit, rounds: projectPlanRounds(plan, jira.items, stage.id),
      tasks: stage.tasks, filedTasks: filed(jira.items, stage.id),
      ...(stage.completion === undefined ? {} : { completion: stage.completion }),
    })),
    // Keep each submission visible while One shot handles it. Only genuine decisions go in waitingOnYou.
    ...((reviews) => reviews.length === 0 ? {} : { reviews: reviews.map(review => ({ stageId: review.stageId, submittedAt: review.submittedAt,
      summary: review.summary.slice(0, 600), criteria: review.criteria, artifacts: review.artifacts })) })(projectPlanReviews(plan)),
    ...(plan.proposal === undefined ? {} : { proposal: { id: plan.proposal.id, summary: plan.proposal.summary, ops: plan.proposal.ops } }),
    waitingOnYou: projectPlanWaitingOnYou(plan, jira.items, mode),
    decisions: plan.decisions.slice(-10),
    omittedDecisions: Math.max(0, plan.decisions.length - 10),
    guidance: human ? MANAGER_HUMAN_PLAN_GUIDANCE : MANAGER_PLAN_GUIDANCE,
  };
  // Keep one reply bounded: long decision logs and filed-Task lists shrink first.
  const readBytes = limitAmount(limits, "planReadKib");
  while (bytes(result) > readBytes && result.decisions.length > 1) { result.decisions.shift(); result.omittedDecisions++; }
  for (const phase of result.phases) {
    while (bytes(result) > readBytes && phase.filedTasks.length > 0 && phase.status === "done") phase.filedTasks.pop();
  }
  return result;
}

/**
 * ADR-311 step 4 `get_playbook`: the built-in playbooks, or one of them in full, with how to
 * start a plan from it. Undefined for an unknown playbook. ADR-393: the human session reads the playbooks with its own guidance.
 */
export function managerPlaybookRead(playbookId: string | undefined, sessionKind?: AgentSessionKind, mode?: "oneShot" | "guided") {
  const human = sessionKind === "human";
  if (playbookId === undefined) {
    return { playbooks: projectPlaybookCatalog(), guidance: human ? `Read one with get_playbook(playbookId). ${MANAGER_HUMAN_PLAN_GUIDANCE}`
      : "Pick the playbook closest to the goal and read it with get_playbook(playbookId), or plan without one." };
  }
  const playbook = projectPlaybook(playbookId);
  if (playbook === undefined) return undefined;
  return {
    playbook: { id: playbook.id, title: playbook.title, summary: playbook.summary,
      phases: playbook.phases.map((phase, index) => ({ phase: index, id: phase.id, title: phase.title, goal: phase.goal, doneWhen: visibleCriteria(phase, mode), tasks: phase.tasks })) },
    guidance: human ? MANAGER_HUMAN_PLAN_GUIDANCE : `Start the plan with plan_edit ops [{"op":"applyPlaybook","playbookId":"${playbook.id}"}] while it holds only Phase 0 (expectedVersion 0 creates it): this copies these phases and planned tasks. Adapt the sample phases to the requested features or deliverables. Fold setup, investigation and polish into their Tasks and doneWhen criteria. In One shot adapt the template in the same edit. Keep You tasks only for decisions the human reserved or must make. Assign routine choices and tests to the team and replace optional sign-offs in doneWhen with verifiable checks. Preserve required approvals. In other modes adapt the template with the human in this edit or later. ${PLANNING_GUIDANCE} A playbook only plans work. It files nothing.`,
  };
}

/** Keep active phases and constraints in view, identifying omitted rows within the plan's byte budget. */
export function managerPlanOverview(plan: ProjectPlanState | undefined, jira: ProjectJiraProjection,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS, mode?: "oneShot" | "guided") {
  if (plan === undefined) return undefined;
  const blockBytes = limitAmount(limits, "agentPlanOverviewKib");
  const running = (stage: ProjectPlanStage) => {
    const open = filed(jira.items, stage.id).filter(({ state }) => state !== "CLOSED" && state !== "CANCELLED");
    const omissions: { omittedTasks?: number; omittedFiledTasks?: number } = {};
    if (open.length > 8) omissions.omittedFiledTasks = open.length - 8;
    return {
      id: stage.id, title: stage.title, doneWhen: visibleCriteria(stage, projectPlanStageStatus(plan, stage.id) === "active" ? mode : undefined), gate: stage.gate,
      ...(stage.explicitReview ? { explicitReview: true } : {}),
      ...(projectPlanStageStatus(plan, stage.id) === "inReview" ? { inReview: true } : {}),
      rounds: { used: projectPlanRounds(plan, jira.items, stage.id), limit: stage.roundLimit },
      // The human's answers to their own tasks are part of the active phases' state.
      tasks: stage.tasks.map(task => ({ id: task.id, title: task.title, owner: task.owner, ...(task.after.length ? { after: task.after } : {}),
        ...(task.choices === undefined ? {} : { choices: task.choices }),
        ...(task.done === undefined ? {} : { done: { ...(task.done.choice === undefined ? {} : { choice: task.done.choice }),
          ...(task.done.note === undefined ? {} : { note: task.done.note.slice(0, 200) }) } }) })),
      filedTasks: open.slice(0, 8), ...omissions,
    };
  };
  const active = projectPlanActiveStageIds(plan).map(id => running(plan.stages.find(stage => stage.id === id)!));
  const omissions: { omittedPhases?: number; omittedActivePhases?: number; omittedWaitingOnYou?: number;
    omittedDecisions?: number; omittedGuardrails?: number } = {};
  if (plan.decisions.length > 3) omissions.omittedDecisions = plan.decisions.length - 3;
  const block = {
    version: plan.version, goal: plan.goal.slice(0, 200), accepted: plan.acceptedAt !== undefined,
    phases: plan.stages.map((candidate, index) => ({ phase: index, id: candidate.id, title: candidate.title, status: projectPlanStageStatus(plan, candidate.id),
      ...(index === 0 || candidate.after === undefined ? {} : { after: projectPlanStageAfter(plan, candidate.id) }) })),
    ...(active.length === 0 ? { finished: true } : { active }),
    waitingOnYou: [...projectPlanWaitingOnYou(plan, jira.items, mode)],
    decisions: plan.decisions.slice(-3).map(({ at, by, text, byDefault }) => ({
      at, by, ...(byDefault ? { byDefault } : {}), text,
    })),
    guardrails: [...plan.guardrails],
    ...omissions,
    pinnedArtifacts: [...pinnedArtifacts(plan).slice(0, 8)],
    more: "plan_read",
  };
  // Measure with each omission marker present. A marker itself can push the last row over budget.
  let size = bytes(block);
  if (size <= blockBytes) return block;
  const trim = (rows: unknown[], removed?: () => void, keep = 0, preserveLatest = false) => {
    while (rows.length > keep && size > blockBytes) {
      // Bulk-drop rows that cannot fit, then measure with the omission count included.
      do {
        const row = preserveLatest ? rows.shift() : rows.pop();
        size -= bytes(row) + (rows.length ? 1 : 0);
        removed?.();
      } while (rows.length > keep && size > blockBytes);
      size = bytes(block);
    }
  };
  trim(block.pinnedArtifacts);
  const omitDecision = () => { block.omittedDecisions = (block.omittedDecisions ?? 0) + 1; };
  trim(block.decisions, omitDecision, 1, true);
  // Spare the latest decision and guardrails before surplus Task titles, even on parallel plans.
  const reverse = [...active].reverse();
  for (const phase of reverse) trim(phase.filedTasks, () => { phase.omittedFiledTasks = (phase.omittedFiledTasks ?? 0) + 1; });
  for (const phase of reverse) trim(phase.tasks, () => { phase.omittedTasks = (phase.omittedTasks ?? 0) + 1; });
  trim(block.phases, () => { block.omittedPhases = (block.omittedPhases ?? 0) + 1; }, 1);
  trim(block.waitingOnYou, () => { block.omittedWaitingOnYou = (block.omittedWaitingOnYou ?? 0) + 1; });
  trim(block.guardrails, () => { block.omittedGuardrails = (block.omittedGuardrails ?? 0) + 1; });
  trim(active, () => { block.omittedActivePhases = (block.omittedActivePhases ?? 0) + 1; });
  trim(block.decisions, omitDecision);
  // Even the goal alone can exceed the smallest configured budget after JSON escaping.
  if (size > blockBytes) block.goal = "";
  return block;
}
