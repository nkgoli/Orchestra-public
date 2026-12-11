/** ADR-311: the shared plan as the Agent reads it: phases with status and rounds, planned and filed tasks, and what waits on whom. Derived from committed state only. */
import { projectPlanActiveStageIds, projectPlanOpenYouTasks, projectPlanPhaseLabel, projectPlanReviews, projectPlanRoundsSince, projectPlanStagePrerequisites,
  projectPlanStageStatus, projectPlaybook, projectPlaybookCatalog, type ProjectJiraItem, type ProjectJiraWorkListItem, type ProjectJiraProjection, type ProjectPlanStage,
  type ProjectPlanState, DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type AgentSessionKind } from "../domain/index.js";

/** Measures the serialized size, including JSON escaping. */
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** ADR-472: the same outcome rule governs both planning and direct delegation. */
export const MANAGER_TASK_OUTCOME_GUIDANCE = "Default to one Task per outcome. One subagent implements, verifies and submits it. Split only for independent deliverables, required independent review or a known runtime limit that prevents completion in one Task.";

/** The fixed guidance that turns the plan into rounds of work. */
export const MANAGER_PLAN_GUIDANCE = `Work every active phase in parallel. List only required predecessors in after ([] starts right after Phase 0). ${MANAGER_TASK_OUTCOME_GUIDANCE} Before delegating, use plan_read if omitted guardrails, phases or Tasks could affect this work. File an active phase's work with delegate_work(stageId, and planTaskId for a planned task); work you file while its Tasks still run joins the current round. Ask the builder of anything people see or play to test it in its own Task: open the Preview in the browser, try the flows its done-when names and report each as a browser check with screenshots, which the phase review shows the human; file a separate test Task only when the human or the plan asks for one. When a round's request ends, review it once against the phase's done-when and put every change it needs in one fix Task (delegate_work with fixes); a fix continues its round and is not reviewed again. Then file the next round, or submit_stage when the done-when is met or the rounds are used up. Never file work for a phase that has not started. When you need the human's input or pick, add a You task (owner you, with choices for options); the human is asked once the tasks it comes after are done, and their answer wakes you. Only the human approves a phase.`;

/**
 * ADR-405: a new product moves through one flow, and after each step the Agent asks the human and goes on
 * without an answer. ADR-494: the screens after the Home screen are designed side by side, a guided step never
 * stops to ask, and a plan keeps its critical path short so subagents work side by side.
 */
export const MANAGER_FLOW_GUIDANCE = "For a new product or a large goal, go one step at a time: Mind map, Design, Plan, Code. "
  + "Mind map: the product, its people, features and constraints as branches (diagram_write). "
  + "Design: screens for its features, a screen or a few linked ones per main flow, from a template when one fits (design_from_template), "
  // ADR-494: the Home screen sets the look, then the other screens are designed side by side.
  + "on a look the human picks from three suggested themes (design_theme_write): the Home screen first, then the others side by side, one "
  // ADR-495: or the Agent's own helper agents, when it designs the screens itself.
  + "design Task or your own helper agent each; work without screens, such as a report, skips it. "
  + "After the mind map and after the designs, ask_human whether to go on, with choices, and end your turn; "
  + "on \"No answer in … Continue on your own judgement.\" go on. "
  // ADR-494: a short critical path keeps the subagents busy.
  + "Plan (get_playbook, plan_edit): planned tasks cite the Designs/<name> screens and Diagrams/<name> branches they build. Keep the critical "
  + "path short: a small foundation, then each phase after only the phases it needs, so unrelated phases run side by side, and in each phase "
  + "tasks on separate paths, each after another only when it needs that result; draw architecture, flowchart or sequence diagrams only when the build "
  + "needs them; then submit_stage(phase-0) with the mind map and designs as artifacts. Code, once approved: work every active phase with "
  + "delegate_work(stageId), then submit_stage (unanswered, it is approved by default). Cite approved phases' artifacts in Tasks. "
  // ADR-492: the guided journey asks for one step at a time, and the human picks the next in it. ADR-494: nothing in it stops to ask.
  + "When the human asks for one step and says they will choose the next, do only that step, never ask_human: use the template, theme or feel "
  + "they named and choose the rest yourself, then end your turn. "
  + "The human may start at any step, skip one or reorder: follow them.";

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
export function projectPlanWaitingOnYou(plan: ProjectPlanState, items: readonly ProjectJiraItem[]): readonly string[] {
  return [
    ...projectPlanReviews(plan).map(review => `Approve ${projectPlanPhaseLabel(plan, review.stageId)}, or ask for another round`),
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
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS, sessionKind?: AgentSessionKind) {
  const human = sessionKind === "human";
  if (plan === undefined) {
    if (human) return { plan: null, guidance: `This project has no plan yet. ${MANAGER_HUMAN_PLAN_GUIDANCE}` };
    // ADR-405: the plan comes after the mind map and the designs, and builds what they show.
    return { plan: null, guidance: `This project has no plan. For a new product or a large goal, draft one after the mind map and the designs with plan_edit(expectedVersion 0): a goal, phases after Phase 0 Planning, and planned tasks that cite the Designs/<name> screens and Diagrams/<name> branches they build, usually by adapting a playbook (get_playbook). ${MANAGER_TASK_OUTCOME_GUIDANCE} Then submit_stage(phase-0) with the mind map and the designs among its artifacts, for the human to approve.` };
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
      doneWhen: stage.doneWhen, gate: stage.gate, roundLimit: stage.roundLimit, rounds: projectPlanRounds(plan, jira.items, stage.id),
      tasks: stage.tasks, filedTasks: filed(jira.items, stage.id),
      ...(stage.completion === undefined ? {} : { completion: stage.completion }),
    })),
    // ADR-359: every phase waiting for the human's review.
    ...((reviews) => reviews.length === 0 ? {} : { reviews: reviews.map(review => ({ stageId: review.stageId, submittedAt: review.submittedAt,
      summary: review.summary.slice(0, 600), criteria: review.criteria, artifacts: review.artifacts })) })(projectPlanReviews(plan)),
    ...(plan.proposal === undefined ? {} : { proposal: { id: plan.proposal.id, summary: plan.proposal.summary, ops: plan.proposal.ops } }),
    waitingOnYou: projectPlanWaitingOnYou(plan, jira.items),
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
export function managerPlaybookRead(playbookId: string | undefined, sessionKind?: AgentSessionKind) {
  const human = sessionKind === "human";
  if (playbookId === undefined) {
    return { playbooks: projectPlaybookCatalog(), guidance: human ? `Read one with get_playbook(playbookId). ${MANAGER_HUMAN_PLAN_GUIDANCE}`
      : "Pick the playbook closest to the goal and read it with get_playbook(playbookId), or plan without one." };
  }
  const playbook = projectPlaybook(playbookId);
  if (playbook === undefined) return undefined;
  return {
    playbook: { id: playbook.id, title: playbook.title, summary: playbook.summary,
      phases: playbook.phases.map((phase, index) => ({ phase: index, id: phase.id, title: phase.title, goal: phase.goal, doneWhen: phase.doneWhen, tasks: phase.tasks })) },
    guidance: human ? MANAGER_HUMAN_PLAN_GUIDANCE : `Start the plan with plan_edit ops [{"op":"applyPlaybook","playbookId":"${playbook.id}"}] while it holds only Phase 0 (expectedVersion 0 creates it): this copies these phases and planned tasks. In the same batch or later, adapt it to the goal with the human: set the goal, and rename, add or remove phases and tasks. ${MANAGER_TASK_OUTCOME_GUIDANCE} A playbook only plans work; it files nothing.`,
  };
}

/** Keep active phases and constraints in view, identifying omitted rows within the plan's byte budget. */
export function managerPlanOverview(plan: ProjectPlanState | undefined, jira: ProjectJiraProjection,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {
  if (plan === undefined) return undefined;
  const blockBytes = limitAmount(limits, "agentPlanOverviewKib");
  const running = (stage: ProjectPlanStage) => {
    const open = filed(jira.items, stage.id).filter(({ state }) => state !== "CLOSED" && state !== "CANCELLED");
    const omissions: { omittedTasks?: number; omittedFiledTasks?: number } = {};
    if (open.length > 8) omissions.omittedFiledTasks = open.length - 8;
    return {
      id: stage.id, title: stage.title, doneWhen: stage.doneWhen, gate: stage.gate,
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
    waitingOnYou: [...projectPlanWaitingOnYou(plan, jira.items)],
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
