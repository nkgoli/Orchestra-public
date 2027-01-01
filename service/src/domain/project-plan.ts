/**
 * ADR-311: one optional shared plan per project. It holds the goal, guardrails and phases
 * (stages) in order, starting with Phase 0 Planning, and each phase's planned tasks. The
 * Agent and the human change it through validated operations, and the human approves each
 * human-gated phase. These are pure transitions: callers persist, authorize and name the
 * actor. Orchestra never writes plan content, chooses work or finishes a phase by itself.
 */
import type { CommittedDomainEvent, JsonObject } from "./platform-event.js";
import type { ProjectJiraItem } from "./project-jira.js";
import { projectPlaybook, projectPlaybookOps } from "./project-playbooks.js";

export const PROJECT_PLAN_EVENT_SCHEMA = "orchestra.project-plan.transitioned.v1";
export const PROJECT_PLAN_AGGREGATE_TYPE = "projectPlan";
/** Phase 0, Planning: every plan starts there, and approving it accepts the plan. */
export const PLANNING_STAGE_ID = "phase-0";
export const DEFAULT_PLAN_ROUND_LIMIT = 3;

/** Bound individual edits and phase contents. A project can keep adding phases for its lifetime. */
export const PROJECT_PLAN_LIMITS = Object.freeze({
  tasksPerStage: 16, title: 32, doneWhen: 80, doneWhenLines: 8, goal: 600,
  guardrails: 8, guardrail: 160, stageGoal: 240, ops: 64, decisions: 50, decision: 280,
  summary: 2000, criteria: 16, criterion: 200, note: 280, artifacts: 16, artifact: 256,
  feedback: 2000, roundLimit: 10, after: 15, choices: 6, choice: 48, change: 1200,
  /** One batch from outside is short; a whole outline may rewrite a full plan in one edit. */
  outline: 16_000, outlineOps: 256,
});

const PLAN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;

export type ProjectPlanOwner = "you" | "agent" | "team";
export type ProjectPlanGate = "human" | "agent";
export type ProjectPlanStageStatus = "done" | "active" | "inReview" | "next" | "later";

/** Who is changing the plan. Only a human accepts the plan or approves a human-gated phase (PM-104). */
export interface ProjectPlanActor {
  readonly kind: "human" | "agent";
  readonly id: string;
}

/** How the human finished one of their own tasks (ADR-311 step 3). */
export interface ProjectPlanTaskCompletion {
  readonly at: string;
  /** The option picked, for a task that offers choices. */
  readonly choice?: string;
  readonly note?: string;
  /** ADR-337: closed by default after the human's wait, not by the human. */
  readonly byDefault?: true;
}

/** A planned task, drawn as a sub-node of its phase. Filing it creates an ordinary flat Task. */
export interface ProjectPlanTask {
  readonly id: string;
  readonly title: string;
  readonly owner: ProjectPlanOwner;
  /** What finishes the task; empty when not stated. */
  readonly doneWhen: string;
  /** Tasks of the same phase that this one comes after. */
  readonly after: readonly string[];
  /** A You task may offer two to six choices, such as which prototype to keep. */
  readonly choices?: readonly string[];
  /** Set when the human completes one of their own tasks; nothing else completes a planned task. */
  readonly done?: ProjectPlanTaskCompletion;
  /** ADR-337: when a You task became the human's in its phase; its wait starts no earlier. */
  readonly yoursSince?: string;
}

/** Bounded service proof. The exact checks remain on the corresponding immutable Task submissions. */
export interface ProjectPlanProof {
  readonly tasks: number;
  readonly checks: number;
  readonly sceneReceipts: number;
  readonly criteria: readonly { readonly criterion: string; readonly digest: string }[];
}

/** How a phase finished: approved by the human, or completed by the Agent under an `agent` gate. */
export interface ProjectPlanStageCompletion {
  readonly proof?: ProjectPlanProof;
  readonly at: string;
  readonly by: "human" | "agent";
  readonly summary: string;
  readonly artifacts: readonly string[];
  /** Project head commit when the phase was approved, pinning its artifacts. */
  readonly headCommit?: string;
  /** ADR-337: approved by default after the human's wait. */
  readonly byDefault?: true;
}

export interface ProjectPlanStage {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly doneWhen: readonly string[];
  readonly gate: ProjectPlanGate;
  /** A deliberately requested human gate is distinct from the default review checkpoint. */
  readonly explicitReview?: true;
  readonly roundLimit: number;
  readonly tasks: readonly ProjectPlanTask[];
  /**
   * ADR-359: the earlier phases this phase comes after; it starts once they are done. Absent means
   * the phase before it, as every phase ran before; empty means Phase 0 alone, which every phase but
   * Phase 0 waits for.
   */
  readonly after?: readonly string[];
  /** ADR-359: when this phase started or was last sent back; its rounds are the requests filed since. */
  readonly roundsSince?: string;
  readonly completion?: ProjectPlanStageCompletion;
}

/** The Agent's honest check of one done-when criterion. */
export interface ProjectPlanCriterionCheck {
  readonly criterion: string;
  readonly met: boolean;
  readonly note: string;
}

/** A submitted phase waiting for the human's decision on its parked approval. */
export interface ProjectPlanStageReview {
  readonly proof?: ProjectPlanProof;
  readonly stageId: string;
  readonly summary: string;
  readonly criteria: readonly ProjectPlanCriterionCheck[];
  readonly artifacts: readonly string[];
  readonly submittedAt: string;
  readonly submittedBy: string;
  readonly approvalId: string;
}

/** An Agent-authored change to an accepted plan, applied only if the human accepts it. */
export interface ProjectPlanProposal {
  readonly id: string;
  readonly summary: string;
  readonly ops: readonly ProjectPlanEditOp[];
  readonly basedOnVersion: number;
  readonly proposedAt: string;
  readonly proposedBy: string;
}

export interface ProjectPlanDecision {
  readonly at: string;
  readonly by: "human" | "agent";
  readonly text: string;
  /** ADR-337: the human's standing default decided it after their wait. */
  readonly byDefault?: true;
}

/** ADR-337: a decision the human's default makes after they have not answered for this many minutes. */
export interface ProjectPlanDefault {
  readonly minutes: number;
  /** Only a service-initiated routine phase decision may use the immediate One shot policy. */
  readonly oneShot?: true;
}

export interface ProjectPlanState {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly version: number;
  readonly goal: string;
  readonly guardrails: readonly string[];
  readonly stages: readonly ProjectPlanStage[];
  /** The first active phase in plan order; absent once every phase is done. ADR-359: projectPlanActiveStageIds lists them all. */
  readonly activeStageId?: string;
  /** When the human approved Phase 0 and so accepted the plan. */
  readonly acceptedAt?: string;
  /**
   * The first active phase's rounds are the requests filed for it at or after this instant, except work that continued a
   * round still working (ADR-326). ADR-359: each active phase keeps its own `roundsSince`; this is read only for a phase
   * stored without one, from a plan with one active phase.
   */
  readonly roundsSince: string;
  /** The first phase waiting for review. ADR-359: `reviews` lists every one; read them with projectPlanReviews. */
  readonly review?: ProjectPlanStageReview;
  /** ADR-359: every phase waiting for the human's review, oldest first. */
  readonly reviews?: readonly ProjectPlanStageReview[];
  readonly proposal?: ProjectPlanProposal;
  /** Newest last, at most PROJECT_PLAN_LIMITS.decisions. */
  readonly decisions: readonly ProjectPlanDecision[];
  /** The built-in playbook the plan was started from or switched to; absent for a plan drafted from scratch. */
  readonly playbook?: ProjectPlanPlaybookOrigin;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A plan's playbook and the plan version right after it was applied: any later version changed it. */
export interface ProjectPlanPlaybookOrigin {
  readonly id: string;
  readonly version: number;
}

/** One validated plan change. Positions are relative (`before`), so the Agent never computes layout. */
export type ProjectPlanEditOp =
  | { readonly op: "setGoal"; readonly goal: string; readonly guardrails?: readonly string[] }
  | { readonly op: "addStage"; readonly id: string; readonly title: string; readonly goal?: string;
      readonly doneWhen?: readonly string[]; readonly gate?: ProjectPlanGate; readonly roundLimit?: number;
      readonly before?: string; readonly after?: readonly string[] }
  | { readonly op: "updateStage"; readonly stageId: string; readonly title?: string; readonly goal?: string;
      readonly doneWhen?: readonly string[]; readonly after?: readonly string[] }
  | { readonly op: "moveStage"; readonly stageId: string; readonly before?: string }
  | { readonly op: "removeStage"; readonly stageId: string }
  | { readonly op: "setGate"; readonly stageId: string; readonly gate: ProjectPlanGate }
  | { readonly op: "setLoop"; readonly stageId: string; readonly roundLimit: number }
  | { readonly op: "addTask"; readonly stageId: string; readonly id: string; readonly title: string;
      readonly owner?: ProjectPlanOwner; readonly doneWhen?: string; readonly after?: readonly string[]; readonly choices?: readonly string[] }
  | { readonly op: "updateTask"; readonly taskId: string; readonly title?: string; readonly owner?: ProjectPlanOwner;
      readonly doneWhen?: string; readonly after?: readonly string[]; readonly choices?: readonly string[] }
  /** Moves a task before another task of the target phase, or to its end. */
  | { readonly op: "moveTask"; readonly taskId: string; readonly stageId: string; readonly before?: string }
  | { readonly op: "removeTask"; readonly taskId: string }
  | { readonly op: "recordDecision"; readonly text: string }
  /**
   * The human completes one of their own tasks, picking one of its choices when it has them.
   * ADR-337: `byDefault` closes it after the human's wait; only the service sets it, never input.
   */
  | { readonly op: "completeTask"; readonly taskId: string; readonly choice?: string; readonly note?: string; readonly byDefault?: ProjectPlanDefault }
  /** Copies a built-in playbook into a plan that holds only Phase 0 (ADR-311 step 4). */
  | { readonly op: "applyPlaybook"; readonly playbookId: string }
  /**
   * Replaces a draft plan's phases and tasks with another built-in playbook's. A draft files work only in
   * Phase 0, so its filed Tasks stay there, shown as Tasks without a planned task.
   */
  | { readonly op: "switchPlaybook"; readonly playbookId: string }
  /** The human starts a project already underway at a later phase; the phases before it count as done. */
  | { readonly op: "startAt"; readonly stageId: string };

export type ProjectPlanAction =
  | "created" | "edited" | "stageSubmitted" | "stageCompleted" | "stageApproved" | "stageReturned"
  | "changeProposed" | "proposalAccepted" | "proposalDeclined";

/** Full next state and prior version for one conditional append. */
export interface ProjectPlanTransition {
  readonly type: typeof PROJECT_PLAN_EVENT_SCHEMA;
  readonly action: ProjectPlanAction;
  readonly previousVersion: number;
  readonly state: ProjectPlanState;
  /** What a human edit changed, told to the Agent and the conversation (ADR-311 step 3). */
  readonly change?: string;
  /** Expected Manager reply when this One shot approval returns in the submitting turn. */
  readonly inlineReplyId?: string;
}

/** A typed rejection returned to whoever asked; the plan is unchanged. */
export class ProjectPlanError extends Error {
  override readonly name = "ProjectPlanError";

  /** Carries a stable reason code, such as PLAN_STAGE_DONE. */
  constructor(readonly code: string, readonly correction?: string) {
    super(code);
  }
}

/** The Agent may change tasks and record decisions in an accepted plan; anything else is proposed (ADR-311). */
const AGENT_OPS_AFTER_ACCEPTANCE = new Set<ProjectPlanEditOp["op"]>(["addTask", "updateTask", "moveTask", "removeTask", "recordDecision"]);

const OP_KEYS: Readonly<Record<ProjectPlanEditOp["op"], readonly string[]>> = {
  setGoal: ["goal", "guardrails"],
  addStage: ["id", "title", "goal", "doneWhen", "gate", "roundLimit", "before", "after"],
  updateStage: ["stageId", "title", "goal", "doneWhen", "after"],
  moveStage: ["stageId", "before"],
  removeStage: ["stageId"],
  setGate: ["stageId", "gate"],
  setLoop: ["stageId", "roundLimit"],
  addTask: ["stageId", "id", "title", "owner", "doneWhen", "after", "choices"],
  updateTask: ["taskId", "title", "owner", "doneWhen", "after", "choices"],
  moveTask: ["taskId", "stageId", "before"],
  removeTask: ["taskId"],
  recordDecision: ["text"],
  completeTask: ["taskId", "choice", "note"],
  applyPlaybook: ["playbookId"],
  switchPlaybook: ["playbookId"],
  startAt: ["stageId"],
};

/** Parses one batch of edit operations, rejecting unknown fields and normalizing text. */
export function parseProjectPlanEditOps(value: unknown): readonly ProjectPlanEditOp[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_PLAN_LIMITS.ops) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  // One invalid edit rejects the whole batch. Report every malformed operation
  // together so a Manager can correct the batch in one round trip. Never echo values.
  const ops: ProjectPlanEditOp[] = [];
  const errors: string[] = [];
  let first: ProjectPlanError | undefined;
  for (const [index, entry] of value.entries()) {
    try { ops.push(parseOp(entry)); }
    catch (error) {
      if (!(error instanceof ProjectPlanError)) throw error;
      first ??= error;
      const kind = entry?.op;
      const known = typeof kind === "string" && Object.hasOwn(OP_KEYS, kind);
      const fields = known ? OP_KEYS[kind as ProjectPlanEditOp["op"]] : [];
      const hint = !known ? "use a supported op"
        : Object.keys(entry).some(key => key !== "op" && !fields.includes(key)) ? "allowed fields " + fields.join(", ")
        : error.code === "PLAN_ID_INVALID" ? "use lowercase letters, digits and hyphens, up to 40 characters"
        : kind === "addStage" || kind === "updateStage" ? "use a title up to 32 characters and doneWhen as up to 8 strings of 80 characters each"
        : kind === "addTask" || kind === "updateTask" ? "use a title up to 32 characters, doneWhen as one string of up to 80 characters and owner you, agent or team"
        : "check required values for " + fields.join(", ");
      errors.push("ops[" + index + "] " + (known ? kind + " " : "") + error.code + " - " + hint);
    }
  }
  if (first) throw new ProjectPlanError(first.code, "No plan edits applied. Correct the batch and submit with a new requestId. " +
    errors.join(". ").slice(0, 1800));
  return ops;
}

/** Validates one operation's shape; plan-dependent rules are checked when it is applied. */
function parseOp(value: unknown): ProjectPlanEditOp {
  const input = record(value);
  const op = input["op"];
  if (typeof op !== "string" || !Object.hasOwn(OP_KEYS, op)) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const kind = op as ProjectPlanEditOp["op"];
  const allowed = new Set(["op", ...OP_KEYS[kind]]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const optional = <T>(key: string, parse: (value: unknown) => T): { readonly [key: string]: T } =>
    input[key] === undefined ? {} : { [key]: parse(input[key]) };
  switch (kind) {
    case "setGoal":
      return { op: kind, goal: text(input["goal"], PROJECT_PLAN_LIMITS.goal), ...optional("guardrails", v => texts(v, PROJECT_PLAN_LIMITS.guardrails, PROJECT_PLAN_LIMITS.guardrail)) } as ProjectPlanEditOp;
    case "addStage":
      return { op: kind, id: planId(input["id"]), title: text(input["title"], PROJECT_PLAN_LIMITS.title),
        ...optional("goal", v => text(v, PROJECT_PLAN_LIMITS.stageGoal, true)), ...optional("doneWhen", doneWhenLines),
        ...optional("gate", gate), ...optional("roundLimit", roundLimit), ...optional("before", planId), ...optional("after", stageAfterIds) } as ProjectPlanEditOp;
    case "updateStage":
      return { op: kind, stageId: planId(input["stageId"]), ...optional("title", v => text(v, PROJECT_PLAN_LIMITS.title)),
        ...optional("goal", v => text(v, PROJECT_PLAN_LIMITS.stageGoal, true)), ...optional("doneWhen", doneWhenLines),
        ...optional("after", stageAfterIds) } as ProjectPlanEditOp;
    case "moveStage":
      return { op: kind, stageId: planId(input["stageId"]), ...optional("before", planId) } as ProjectPlanEditOp;
    case "removeStage":
      return { op: kind, stageId: planId(input["stageId"]) };
    case "setGate":
      return { op: kind, stageId: planId(input["stageId"]), gate: gate(input["gate"]) };
    case "setLoop":
      return { op: kind, stageId: planId(input["stageId"]), roundLimit: roundLimit(input["roundLimit"]) };
    case "addTask":
      return { op: kind, stageId: planId(input["stageId"]), id: planId(input["id"]), title: text(input["title"], PROJECT_PLAN_LIMITS.title),
        ...optional("owner", owner), ...optional("doneWhen", v => text(v, PROJECT_PLAN_LIMITS.doneWhen, true)),
        ...optional("after", afterIds), ...optional("choices", v => choiceList(v, false)) } as ProjectPlanEditOp;
    case "updateTask":
      return { op: kind, taskId: planId(input["taskId"]), ...optional("title", v => text(v, PROJECT_PLAN_LIMITS.title)),
        ...optional("owner", owner), ...optional("doneWhen", v => text(v, PROJECT_PLAN_LIMITS.doneWhen, true)),
        ...optional("after", afterIds), ...optional("choices", v => choiceList(v, true)) } as ProjectPlanEditOp;
    case "moveTask":
      return { op: kind, taskId: planId(input["taskId"]), stageId: planId(input["stageId"]), ...optional("before", planId) } as ProjectPlanEditOp;
    case "removeTask":
      return { op: kind, taskId: planId(input["taskId"]) };
    case "recordDecision":
      return { op: kind, text: text(input["text"], PROJECT_PLAN_LIMITS.decision) };
    case "completeTask":
      return { op: kind, taskId: planId(input["taskId"]), ...optional("choice", v => text(v, PROJECT_PLAN_LIMITS.choice)),
        ...optional("note", v => text(v, PROJECT_PLAN_LIMITS.note)) } as ProjectPlanEditOp;
    case "applyPlaybook":
    case "switchPlaybook": {
      const playbookId = planId(input["playbookId"]);
      if (projectPlaybook(playbookId) === undefined) throw new ProjectPlanError("PLAN_PLAYBOOK_NOT_FOUND");
      return { op: kind, playbookId };
    }
    case "startAt":
      return { op: kind, stageId: planId(input["stageId"]) };
  }
}

/** Creates the plan with Phase 0 active when absent, then applies one atomic batch of edits. */
export function editProjectPlan(current: ProjectPlanState | undefined, input: {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly ops: readonly ProjectPlanEditOp[];
  readonly actor: ProjectPlanActor;
  readonly at: string;
}): ProjectPlanTransition {
  if (input.ops.length === 0 || input.ops.length > PROJECT_PLAN_LIMITS.outlineOps) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const base = current ?? initialPlan(input);
  const edited = applyEdits(base, input.ops, input.actor, input.at);
  const state = { ...edited, version: (current?.version ?? 0) + 1, updatedAt: input.at };
  // The Agent is told what the human changed; its own edits need no summary.
  return transition(current === undefined ? "created" : "edited", current?.version ?? 0, state,
    input.actor.kind === "human" ? changeSummary(current, input.ops, state) : undefined);
}

/**
 * ADR-312 Outline: the plan as a few lines of text. An optional goal line comes first, then
 * one line per phase with its tasks indented; a task owned by you or the Agent is marked.
 */
export function projectPlanOutline(state: ProjectPlanState | undefined): string {
  const plan = state ?? blankProjectPlan("");
  const lines = [`Goal: ${plan.goal}`.trimEnd()];
  plan.stages.forEach((stage, index) => {
    lines.push(`Phase ${index}: ${stage.title}`);
    for (const task of stage.tasks) lines.push(`  ${task.title}${task.owner === "team" ? "" : ` (${task.owner})`}`);
  });
  return `${lines.join("\n")}\n`;
}

/**
 * The edits that turn the plan into an outline the human typed (ADR-312). Lines match phases
 * and tasks by title; a line left unmatched where an unmatched phase or task stood renames
 * it; other new lines are added and missing ones removed, and the outline's order applies.
 * A task line without an owner mark belongs to the team. The domain then validates every
 * edit, so a done phase or an answered task that the outline would change is rejected.
 */
export function projectPlanOutlineOps(state: ProjectPlanState | undefined, outlineText: string): readonly ProjectPlanEditOp[] {
  const outline = parseOutline(outlineText);
  const plan = state ?? blankProjectPlan("");
  const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();
  const ids = new Set(plan.stages.flatMap(stage => [stage.id, ...stage.tasks.map(({ id }) => id)]));
  const newId = (title: string, fallback: string): string => {
    const slug = title.toLocaleLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 32).replace(/-+$/u, "") || fallback;
    let id = slug;
    for (let suffix = 2; ids.has(id); suffix += 1) id = `${slug}-${suffix}`;
    ids.add(id);
    return id;
  };
  const ops: ProjectPlanEditOp[] = [];
  if (outline.goal !== undefined && outline.goal !== "" && outline.goal !== plan.goal) ops.push({ op: "setGoal", goal: outline.goal });

  // Phases: by title, then by place; the rest are new.
  const phaseIds: string[] = [];
  const kept = new Set<string>();
  outline.phases.forEach((phase, index) => {
    const stage = plan.stages.find(candidate => !kept.has(candidate.id) && same(candidate.title, phase.title));
    if (stage === undefined) return;
    kept.add(stage.id);
    phaseIds[index] = stage.id;
    if (stage.title !== phase.title) ops.push({ op: "updateStage", stageId: stage.id, title: phase.title });
  });
  const added: { readonly id: string; readonly title: string }[] = [];
  outline.phases.forEach((phase, index) => {
    if (phaseIds[index] !== undefined) return;
    const stage = plan.stages[index];
    if (stage !== undefined && !kept.has(stage.id)) {
      kept.add(stage.id);
      phaseIds[index] = stage.id;
      ops.push({ op: "updateStage", stageId: stage.id, title: phase.title });
      return;
    }
    const id = newId(phase.title, `phase-${index}`);
    phaseIds[index] = id;
    added.push({ id, title: phase.title });
  });
  for (const stage of added) ops.push({ op: "addStage", id: stage.id, title: stage.title });

  // Tasks: by title in their own phase, then anywhere (a moved task), then by place in their phase; the rest are new.
  const tasks = plan.stages.flatMap(stage => stage.tasks.map(task => ({ stageId: stage.id, task })));
  const taken = new Set<string>();
  const matched = new Map<string, { readonly stageId: string; readonly task: ProjectPlanTask }>();
  for (const samePhase of [true, false]) {
    outline.phases.forEach((phase, p) => phase.tasks.forEach((line, t) => {
      if (matched.has(`${p}:${t}`)) return;
      const found = tasks.find(({ stageId, task }) => (!samePhase || stageId === phaseIds[p]) && !taken.has(task.id) && same(task.title, line.title));
      if (found !== undefined) { taken.add(found.task.id); matched.set(`${p}:${t}`, found); }
    }));
  }
  outline.phases.forEach((phase, p) => phase.tasks.forEach((_line, t) => {
    const candidate = plan.stages.find(({ id }) => id === phaseIds[p])?.tasks[t];
    if (!matched.has(`${p}:${t}`) && candidate !== undefined && !taken.has(candidate.id)) {
      taken.add(candidate.id);
      matched.set(`${p}:${t}`, { stageId: phaseIds[p]!, task: candidate });
    }
  }));
  const order = new Map<string, string[]>(plan.stages.filter(({ id }) => kept.has(id)).map(stage => [stage.id,
    stage.tasks.filter(({ id }) => taken.has(id)).map(({ id }) => id)]));
  for (const stage of added) order.set(stage.id, []);
  const wanted = new Map<string, string[]>();
  outline.phases.forEach((phase, p) => {
    const stageId = phaseIds[p]!;
    wanted.set(stageId, phase.tasks.map((line, t) => {
      const owner = line.owner ?? "team";
      const found = matched.get(`${p}:${t}`);
      if (found === undefined) {
        const id = newId(line.title, `task-${p}-${t}`);
        ops.push({ op: "addTask", stageId, id, title: line.title, owner });
        order.get(stageId)!.push(id);
        return id;
      }
      const { task } = found;
      if (task.title !== line.title || task.owner !== owner) {
        ops.push({ op: "updateTask", taskId: task.id, ...(task.title === line.title ? {} : { title: line.title }), ...(task.owner === owner ? {} : { owner }) });
      }
      if (found.stageId !== stageId) {
        ops.push({ op: "moveTask", taskId: task.id, stageId });
        order.set(found.stageId, order.get(found.stageId)!.filter(id => id !== task.id));
        order.get(stageId)!.push(task.id);
      }
      return task.id;
    }));
  });
  // Tasks the outline leaves out go, unless their whole phase does.
  for (const { stageId, task } of tasks) if (!taken.has(task.id) && kept.has(stageId)) ops.push({ op: "removeTask", taskId: task.id });
  for (const stage of plan.stages) if (!kept.has(stage.id)) ops.push({ op: "removeStage", stageId: stage.id });

  // The outline's order, with the fewest moves: done and active phases and answered tasks cannot move.
  const running = new Set(projectPlanActiveStageIds(plan));
  const fixedStage = (id: string) => plan.stages.some(stage => stage.id === id && (stage.completion !== undefined || running.has(stage.id)));
  arrange([...plan.stages.filter(({ id }) => kept.has(id)).map(({ id }) => id), ...added.map(({ id }) => id)], phaseIds, fixedStage,
    (stageId, before) => ops.push({ op: "moveStage", stageId, ...(before === undefined ? {} : { before }) }));
  const answered = new Set(tasks.filter(({ task }) => task.done !== undefined).map(({ task }) => task.id));
  for (const [stageId, desired] of wanted) {
    arrange(order.get(stageId)!, desired, id => answered.has(id),
      (taskId, before) => ops.push({ op: "moveTask", taskId, stageId, ...(before === undefined ? {} : { before }) }));
  }
  if (ops.length === 0) throw new ProjectPlanError("PLAN_OUTLINE_UNCHANGED");
  if (ops.length > PROJECT_PLAN_LIMITS.outlineOps) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  return ops;
}

/** A filed Task as the plan reads it: its identity, lifecycle, request and how it closed. */
export type ProjectPlanFiledTask = Pick<ProjectJiraItem, "id" | "key" | "state" | "request"> & {
  readonly latestResolution?: Pick<NonNullable<ProjectJiraItem["latestResolution"]>, "code"> | null;
};

/** Resolutions that deliver a Task's work. A Task closed otherwise did not do it: one stopped settles as WONT_DO. */
const DELIVERED_RESOLUTIONS: ReadonlySet<string> = new Set(["COMPLETED", "FIXED", "VERIFIED"]);

/** Whether a Task's work is done: it closed having delivered it. A Task closed before resolutions were recorded counts. */
export function projectPlanTaskDelivered(item: Pick<ProjectPlanFiledTask, "state" | "latestResolution">): boolean {
  return item.state === "CLOSED" && (item.latestResolution == null || DELIVERED_RESOLUTIONS.has(item.latestResolution.code));
}

/** The latest Task filed for each planned task, by planned task id: another round re-files it, so only its latest Task counts. */
export function projectPlanLatestFiled<T extends ProjectPlanFiledTask>(items: readonly T[]): ReadonlyMap<string, T> {
  const latest = new Map<string, T>();
  for (const item of items.filter(({ request }) => request?.stageId !== undefined && request.planTaskId !== undefined)
    .sort((a, b) => (a.request!.filedAt ?? "").localeCompare(b.request!.filedAt ?? "") || a.key.localeCompare(b.key) || a.id.localeCompare(b.id))) {
    latest.set(item.request!.planTaskId!, item);
  }
  return latest;
}

/**
 * The planned tasks of a phase that are done: a You task once the human completes it, and any
 * other once the latest Task filed for it closes having delivered its work. Another round
 * re-files a planned task, so only its latest Task counts.
 */
export function projectPlanTasksDone(stage: ProjectPlanStage, items: readonly ProjectPlanFiledTask[]): ReadonlySet<string> {
  const latest = projectPlanLatestFiled(items);
  return new Set(stage.tasks.filter(task => {
    const filed = latest.get(task.id);
    return task.done !== undefined || (filed !== undefined && projectPlanTaskDelivered(filed));
  }).map(({ id }) => id));
}

/**
 * ADR-359: the phases a phase waits for. Every phase but Phase 0 waits for Phase 0, which accepts the
 * plan, and for the phases it names in `after`, or the phase before it when it names none.
 */
export function projectPlanStagePrerequisites(state: Pick<ProjectPlanState, "stages">, stageId: string): readonly string[] {
  return prerequisitesAt(state.stages, state.stages.findIndex(({ id }) => id === stageId));
}

/** Bulk reads already know the position of each phase. Avoid scanning the full plan for each one. */
function prerequisitesAt(stages: ProjectPlanState["stages"], index: number): readonly string[] {
  if (index <= 0) return [];
  return [...new Set([stages[0]!.id, ...stages[index]!.after ?? [stages[index - 1]!.id]])];
}

/**
 * ADR-359: the active phases in plan order, each phase not done whose prerequisites are all done. Several may
 * be active.
 */
export function projectPlanActiveStageIds(state: Pick<ProjectPlanState, "stages">): readonly string[] {
  const known = new Set(state.stages.map(({ id }) => id));
  const done = new Set(state.stages.filter(({ completion }) => completion !== undefined).map(({ id }) => id));
  return state.stages.filter((stage, index) => stage.completion === undefined &&
    prerequisitesAt(state.stages, index).every(id => done.has(id) || !known.has(id))).map(({ id }) => id);
}

/** ADR-359: every phase waiting for review, oldest first; a plan stored before reviews ran side by side holds at most `review`. */
export function projectPlanReviews(state: Pick<ProjectPlanState, "review" | "reviews">): readonly ProjectPlanStageReview[] {
  return state.reviews ?? (state.review === undefined ? [] : [state.review]);
}

/** ADR-359: the review a phase waits for, if any. */
export function projectPlanStageReview(state: Pick<ProjectPlanState, "review" | "reviews">, stageId: string): ProjectPlanStageReview | undefined {
  return projectPlanReviews(state).find(review => review.stageId === stageId);
}

/** ADR-359: when an active phase's current rounds began, as it started or was last sent back; undefined for a phase not active. */
export function projectPlanRoundsSince(state: ProjectPlanState, stageId: string): string | undefined {
  if (!projectPlanActiveStageIds(state).includes(stageId)) return undefined;
  return state.stages.find(({ id }) => id === stageId)?.roundsSince ?? state.roundsSince;
}

/**
 * The active phases' open You tasks, in plan order: each the human has not done, once every task it comes
 * after is done. None for a phase while it waits for its review.
 */
export function projectPlanOpenYouTasks(state: ProjectPlanState, items: readonly ProjectPlanFiledTask[]): readonly ProjectPlanTask[] {
  return projectPlanActiveStageIds(state).flatMap(stageId => {
    const stage = state.stages.find(({ id }) => id === stageId)!;
    if (projectPlanStageReview(state, stageId) !== undefined) return [];
    const done = projectPlanTasksDone(stage, items);
    return stage.tasks.filter(task => task.owner === "you" && task.done === undefined && task.after.every(id => done.has(id)));
  });
}

/**
 * ADR-311 step 2: work is filed only for an active phase (ADR-359: several may be), never while it
 * waits for the human, and at most its round limit of rounds per visit. `roundsUsed` counts the rounds
 * already filed for the phase since it started or was sent back. ADR-326: work filed while
 * the current round's Tasks still run continues that round, so it fits even at the limit.
 */
export function assertProjectPlanStageAcceptsWork(state: ProjectPlanState, stageId: string, roundsUsed: number, continuesRound = false): void {
  const stage = state.stages.find(({ id }) => id === stageId);
  if (stage === undefined) throw new ProjectPlanError("PLAN_STAGE_NOT_FOUND");
  if (stage.completion !== undefined) throw new ProjectPlanError("PLAN_STAGE_DONE");
  if (!projectPlanActiveStageIds(state).includes(stage.id)) throw new ProjectPlanError("PLAN_STAGE_NOT_ACTIVE");
  if (projectPlanStageReview(state, stage.id) !== undefined) throw new ProjectPlanError("PLAN_STAGE_IN_REVIEW");
  if (roundsUsed + (continuesRound ? 0 : 1) > stage.roundLimit) throw new ProjectPlanError("PLAN_STAGE_ROUNDS_EXHAUSTED");
}

/** Records the Agent's review of an active phase; an `agent` gate completes it at once. ADR-359: other phases may wait for review too. */
export function submitProjectPlanStage(state: ProjectPlanState, input: {
  readonly proof?: ProjectPlanProof;
  readonly stageId: string;
  readonly summary: string;
  readonly criteria: readonly ProjectPlanCriterionCheck[];
  readonly artifacts: readonly string[];
  /** Required for a human gate: the parked approval that will hold the decision. */
  readonly approvalId?: string;
  /** Tasks filed under the phase that have not closed; a phase with open work cannot be submitted (step 2). */
  readonly openWork?: number;
  readonly actor: ProjectPlanActor;
  readonly at: string;
}): ProjectPlanTransition {
  const stage = state.stages.find(({ id }) => id === input.stageId);
  if (stage === undefined) throw new ProjectPlanError("PLAN_STAGE_NOT_FOUND");
  if (projectPlanStageReview(state, stage.id) !== undefined) throw new ProjectPlanError("PLAN_STAGE_IN_REVIEW");
  if (!projectPlanActiveStageIds(state).includes(stage.id)) throw new ProjectPlanError("PLAN_STAGE_NOT_ACTIVE");
  if ((input.openWork ?? 0) > 0) throw new ProjectPlanError("PLAN_STAGE_WORK_OPEN");
  // A plan to accept needs a goal and a phase to move on to.
  if (stage.id === PLANNING_STAGE_ID && (!state.goal || state.stages.length < 2)) throw new ProjectPlanError("PLAN_INCOMPLETE");
  const summary = text(input.summary, PROJECT_PLAN_LIMITS.summary, false, true);
  if (!Array.isArray(input.criteria) || input.criteria.length > PROJECT_PLAN_LIMITS.criteria) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const criteria = input.criteria.map(parseProjectPlanCriterion);
  const artifacts = texts(input.artifacts, PROJECT_PLAN_LIMITS.artifacts, PROJECT_PLAN_LIMITS.artifact);
  if (stage.gate === "agent") {
    return transition("stageCompleted", state.version, completeStage(state, stage, {
      at: input.at, by: "agent", summary, artifacts, ...(input.proof ? { proof: input.proof } : {}) }, input.at, `${phaseName(state, stage)} completed by the Agent: ${oneLine(summary)}`, "agent"));
  }
  if (input.approvalId === undefined || !input.approvalId.trim()) throw new ProjectPlanError("PLAN_APPROVAL_REQUIRED");
  return transition("stageSubmitted", state.version, settle(state, { ...state, version: state.version + 1, updatedAt: input.at }, [
    ...projectPlanReviews(state),
    { stageId: stage.id, summary, criteria, artifacts, ...(input.proof ? { proof: input.proof } : {}), submittedAt: input.at, submittedBy: input.actor.id, approvalId: input.approvalId },
  ], input.at));
}

/** A parked review hides its You tasks from the inbox. Check the underlying tasks before continuing. */
export function isRoutinePhaseReview(stage: ProjectPlanStage, review: ProjectPlanStageReview): boolean {
  return stage.id === review.stageId && stage.gate === "human" && !stage.explicitReview &&
    !stage.tasks.some(task => task.owner === "you" && task.done === undefined) &&
    review.criteria.every(check => check.met);
}

/** Applies the human's decision on a submitted phase: approve it and start the next, or ask for another round. */
export function decideProjectPlanStage(state: ProjectPlanState, input: {
  readonly stageId: string;
  readonly approvalId: string;
  readonly decision: "approve" | "anotherRound";
  readonly feedback?: string;
  readonly headCommit?: string;
  /** ADR-337: the human's default approves the phase after their wait. */
  readonly byDefault?: ProjectPlanDefault;
  readonly actor: ProjectPlanActor;
  readonly at: string;
}): ProjectPlanTransition {
  if (input.actor.kind !== "human") throw new ProjectPlanError("PLAN_HUMAN_DECISION_REQUIRED");
  const oneShot = input.byDefault?.oneShot === true;
  if (input.byDefault !== undefined && (input.decision !== "approve" ||
    (oneShot ? input.byDefault.minutes !== 0 : !validDefault(input.byDefault)))) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const review = projectPlanReviews(state).find(({ stageId, approvalId }) => stageId === input.stageId && approvalId === input.approvalId);
  if (review === undefined) throw new ProjectPlanError("PLAN_REVIEW_NOT_PENDING");
  const stage = state.stages.find(({ id }) => id === review.stageId)!;
  if (oneShot && !isRoutinePhaseReview(stage, review)) throw new ProjectPlanError("PLAN_HUMAN_DECISION_REQUIRED");
  if (input.headCommit !== undefined && !/^[0-9a-f]{7,64}$/u.test(input.headCommit)) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  if (input.decision === "approve") {
    const planning = stage.id === PLANNING_STAGE_ID;
    const text = input.byDefault === undefined
      ? planning ? "Approved Phase 0: the plan is accepted." : `Approved ${phaseName(state, stage)}.`
      : oneShot ? `One shot automatically approved ${planning ? "Phase 0 and the plan" : phaseName(state, stage)}. Continue with the next ready work and incorporate any new feedback.`
      : `${noAnswer(input.byDefault)}, so ${planning ? "Phase 0 was approved by default: the plan is accepted." : `${phaseName(state, stage)} was approved by default.`}`;
    return transition("stageApproved", state.version, completeStage(state, stage, {
      at: input.at, by: "human", summary: review.summary, artifacts: review.artifacts,
      ...(review.proof ? { proof: review.proof } : {}),
      ...(input.headCommit === undefined ? {} : { headCommit: input.headCommit }),
      ...(input.byDefault === undefined ? {} : { byDefault: true as const }),
    }, input.at, text, "human", input.byDefault !== undefined));
  }
  const feedback = text(input.feedback, PROJECT_PLAN_LIMITS.feedback, false, true);
  return transition("stageReturned", state.version, settle(state, {
    ...state, version: state.version + 1, updatedAt: input.at,
    decisions: decisions(state.decisions, { at: input.at, by: "human", text: bounded(`Another round of ${phaseName(state, stage)}: ${oneLine(feedback)}`, PROJECT_PLAN_LIMITS.decision) }),
  }, projectPlanReviews(state).filter(({ stageId }) => stageId !== stage.id), input.at, new Set([stage.id])));
}

/** Records an Agent-authored change to an accepted plan for the human to accept or decline. */
export function proposeProjectPlanChange(state: ProjectPlanState, input: {
  readonly proposalId: string;
  readonly summary: string;
  readonly ops: readonly ProjectPlanEditOp[];
  readonly actor: ProjectPlanActor;
  readonly at: string;
}): ProjectPlanTransition {
  if (state.acceptedAt === undefined) throw new ProjectPlanError("PLAN_NOT_ACCEPTED");
  if (state.proposal !== undefined) throw new ProjectPlanError("PLAN_PROPOSAL_PENDING");
  if (input.ops.length === 0 || input.ops.length > PROJECT_PLAN_LIMITS.ops) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  // Validate now, as the human would apply it, so a proposal is never known to be inapplicable.
  applyEdits(state, input.ops, { kind: "human", id: "proposal-check" }, input.at);
  return transition("changeProposed", state.version, {
    ...state, version: state.version + 1, updatedAt: input.at,
    proposal: { id: input.proposalId, summary: text(input.summary, PROJECT_PLAN_LIMITS.decision), ops: structuredClone(input.ops) as ProjectPlanEditOp[],
      basedOnVersion: state.version, proposedAt: input.at, proposedBy: input.actor.id },
  });
}

/** Applies or declines the pending proposal on the human's decision. */
export function decideProjectPlanProposal(state: ProjectPlanState, input: {
  readonly proposalId: string;
  readonly decision: "accept" | "decline";
  readonly reason?: string;
  /** ADR-337: the human's default accepts the change after their wait. */
  readonly byDefault?: ProjectPlanDefault;
  readonly actor: ProjectPlanActor;
  readonly at: string;
}): ProjectPlanTransition {
  if (input.actor.kind !== "human") throw new ProjectPlanError("PLAN_HUMAN_DECISION_REQUIRED");
  if (input.byDefault !== undefined && (input.decision !== "accept" || !validDefault(input.byDefault))) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const proposal = state.proposal;
  if (proposal === undefined || proposal.id !== input.proposalId) throw new ProjectPlanError("PLAN_PROPOSAL_NOT_FOUND");
  const { proposal: _pending, ...rest } = state;
  if (input.decision === "accept") {
    const applied = applyEdits(rest, proposal.ops, input.actor, input.at);
    return transition("proposalAccepted", state.version, {
      ...applied, version: state.version + 1, updatedAt: input.at,
      decisions: decisions(applied.decisions, { at: input.at, by: "human", ...(input.byDefault === undefined
        ? { text: bounded(`Accepted the change: ${proposal.summary}`, PROJECT_PLAN_LIMITS.decision) }
        : { text: bounded(`${noAnswer(input.byDefault)}, so the change was accepted by default: ${proposal.summary}`, PROJECT_PLAN_LIMITS.decision), byDefault: true as const }) }),
    });
  }
  const reason = input.reason === undefined ? "" : `: ${oneLine(text(input.reason, PROJECT_PLAN_LIMITS.feedback, false, true))}`;
  return transition("proposalDeclined", state.version, {
    ...rest, version: state.version + 1, updatedAt: input.at,
    decisions: decisions(state.decisions, { at: input.at, by: "human", text: bounded(`Declined the change "${proposal.summary}"${reason}`, PROJECT_PLAN_LIMITS.decision) }),
  });
}

/**
 * Derives a phase's status from committed state; nothing authors it. ADR-359: several phases may be
 * active or in review; a phase is next when each phase it waits for is done or active, later otherwise.
 */
export function projectPlanStageStatus(state: ProjectPlanState, stageId: string): ProjectPlanStageStatus | undefined {
  const stage = state.stages.find(({ id }) => id === stageId);
  if (stage === undefined) return undefined;
  if (stage.completion !== undefined) return "done";
  const active = new Set(projectPlanActiveStageIds(state));
  if (active.has(stageId)) return projectPlanStageReview(state, stageId) !== undefined ? "inReview" : "active";
  const done = new Set(state.stages.filter(({ completion }) => completion !== undefined).map(({ id }) => id));
  return projectPlanStagePrerequisites(state, stageId).every(id => done.has(id) || active.has(id)) ? "next" : "later";
}

/** "Phase N: title", numbering phases from 0 in plan order. */
export function projectPlanPhaseLabel(state: ProjectPlanState, stageId: string): string {
  const index = state.stages.findIndex(({ id }) => id === stageId);
  const stage = state.stages[index];
  return stage === undefined ? stageId : `Phase ${index}: ${stage.title}`;
}

/** Finds a planned task and its phase. */
export function projectPlanTask(state: ProjectPlanState, taskId: string): { readonly stage: ProjectPlanStage; readonly task: ProjectPlanTask } | undefined {
  for (const stage of state.stages) {
    const task = stage.tasks.find(({ id }) => id === taskId);
    if (task !== undefined) return { stage, task };
  }
  return undefined;
}

/** Validates a submitted criterion check. */
export function parseProjectPlanCriterion(value: unknown): ProjectPlanCriterionCheck {
  const input = record(value);
  if (Object.keys(input).some(key => !["criterion", "met", "note"].includes(key)) || typeof input["met"] !== "boolean") {
    throw new ProjectPlanError("PLAN_EDIT_INVALID");
  }
  return { criterion: text(input["criterion"], PROJECT_PLAN_LIMITS.criterion), met: input["met"],
    note: input["note"] === undefined ? "" : text(input["note"], PROJECT_PLAN_LIMITS.note, true) };
}

/** Replays snapshot events from a nonempty history with contiguous versions. */
export function replayProjectPlan(events: readonly Pick<CommittedDomainEvent, "schema" | "payload">[]): ProjectPlanState {
  if (events.length === 0) throw new ProjectPlanError("PLAN_NOT_FOUND");
  let state: ProjectPlanState | undefined;
  for (const event of events) {
    const payload = event.payload as { readonly action?: unknown; readonly state?: ProjectPlanState };
    if (event.schema !== PROJECT_PLAN_EVENT_SCHEMA || typeof payload.action !== "string" || payload.state === undefined) {
      throw new ProjectPlanError("PLAN_EVENT_INVALID");
    }
    const expected = state === undefined ? undefined : state.version + 1;
    if (!Number.isSafeInteger(payload.state.version) || payload.state.version < 1 || (expected !== undefined && payload.state.version !== expected)) {
      throw new ProjectPlanError("PLAN_EVENT_VERSION_GAP");
    }
    state = structuredClone(payload.state);
  }
  return state!;
}

/** The project's current plan from a committed event window, or undefined when it has none. */
export function latestProjectPlan(events: readonly Pick<CommittedDomainEvent, "schema" | "aggregate" | "payload">[],
  projectId: string): ProjectPlanState | undefined {
  let latest: ProjectPlanState | undefined;
  for (const event of events) {
    if (event.aggregate.type !== PROJECT_PLAN_AGGREGATE_TYPE || event.schema !== PROJECT_PLAN_EVENT_SCHEMA) continue;
    const state = (event.payload as { readonly state?: ProjectPlanState }).state;
    if (state?.projectId === projectId && (latest === undefined || state.version > latest.version)) latest = state;
  }
  return latest === undefined ? undefined : structuredClone(latest);
}

/** Delivery metadata belongs to the transition only. Later plan snapshots must never inherit it. */
export function projectPlanPayload(value: ProjectPlanTransition): JsonObject {
  return { action: value.action, state: JSON.parse(JSON.stringify(value.state)) as JsonObject,
    ...(value.inlineReplyId === undefined ? {} : { inlineReplyId: value.inlineReplyId }),
    ...(value.change === undefined ? {} : { change: value.change }) };
}

/** Stored wording for the initial planning criterion. One shot presents readiness separately from consent. */
export const DEFAULT_PLAN_CRITERION = "You approve the plan: the goal, the phases and their tasks.";

/** Phase 0 as every plan starts: Planning, gated by the human, with no tasks yet. */
function planningStage(): ProjectPlanStage {
  return { id: PLANNING_STAGE_ID, title: "Planning", goal: "Agree what we are making, the phases and their tasks.",
    doneWhen: [DEFAULT_PLAN_CRITERION], gate: "human",
    roundLimit: DEFAULT_PLAN_ROUND_LIMIT, tasks: [] };
}

/**
 * The blank plan a project without one starts from: Phase 0 Planning alone, active, at version 0. Plan mode
 * opens on it; it is never stored, and the human's first edit or template records the plan from it, as any
 * first edit does.
 */
export function blankProjectPlan(projectId: string): ProjectPlanState {
  return initialPlan({ aggregateId: "", tenantId: "", projectId, at: "" });
}

/** A new plan: Phase 0 Planning, active at once and gated by the human. */
function initialPlan(input: { readonly aggregateId: string; readonly tenantId: string; readonly projectId: string; readonly at: string }): ProjectPlanState {
  return {
    aggregateId: input.aggregateId, tenantId: input.tenantId, projectId: input.projectId, version: 0,
    goal: "", guardrails: [],
    stages: [planningStage()],
    activeStageId: PLANNING_STAGE_ID, roundsSince: input.at, decisions: [], createdAt: input.at, updatedAt: input.at,
  };
}

/** Marks a phase done, starts every phase that waited only for it (ADR-359) and records the decision. */
function completeStage(state: ProjectPlanState, stage: ProjectPlanStage, completion: ProjectPlanStageCompletion,
  at: string, decisionText: string, by: "human" | "agent", byDefault = false): ProjectPlanState {
  const stages = state.stages.map(candidate => candidate.id === stage.id ? { ...candidate, completion } : candidate);
  return settle(state, {
    ...state, version: state.version + 1, updatedAt: at, stages,
    ...(stage.id === PLANNING_STAGE_ID && state.acceptedAt === undefined ? { acceptedAt: at } : {}),
    decisions: decisions(state.decisions, { at, by, text: bounded(decisionText, PROJECT_PLAN_LIMITS.decision), ...(byDefault ? { byDefault: true as const } : {}) }),
  }, projectPlanReviews(state).filter(({ stageId }) => stageId !== stage.id), at);
}

/**
 * ADR-359: a changed plan's derived fields. Phases that stay active keep when their rounds began,
 * a phase in `restart` begins them again, and each phase the change started begins them now.
 * `activeStageId`, `roundsSince` and `review` mirror the first active phase and the first review
 * for readers of a plan with one of each.
 */
function settle(previous: ProjectPlanState, next: ProjectPlanState, reviews: readonly ProjectPlanStageReview[], at: string,
  restart: ReadonlySet<string> = new Set()): ProjectPlanState {
  const before = new Set(projectPlanActiveStageIds(previous));
  const active = new Set(projectPlanActiveStageIds(next));
  const stages = next.stages.map(stage => !active.has(stage.id) ? stage : { ...stage,
    roundsSince: restart.has(stage.id) || !before.has(stage.id) ? at : stage.roundsSince ?? previous.roundsSince });
  const first = stages.find(({ id }) => active.has(id));
  const { activeStageId: _active, review: _review, reviews: _reviews, ...rest } = next;
  return { ...rest, stages, roundsSince: first?.roundsSince ?? next.roundsSince, ...(first === undefined ? {} : { activeStageId: first.id }),
    ...(reviews.length === 0 ? {} : { review: reviews[0]!, reviews: [...reviews] }) };
}

interface MutableStage {
  id: string;
  title: string;
  goal: string;
  doneWhen: string[];
  gate: ProjectPlanGate;
  explicitReview?: true;
  roundLimit: number;
  tasks: ProjectPlanTask[];
  /** Replaced, never changed in place. */
  after?: readonly string[];
  roundsSince?: string;
  completion?: ProjectPlanStageCompletion;
}

/** Applies edits in order to a copy; any rejection leaves the plan unchanged. */
function applyEdits(state: ProjectPlanState, ops: readonly ProjectPlanEditOp[], actor: ProjectPlanActor, at: string): ProjectPlanState {
  let goal = state.goal;
  let guardrails = [...state.guardrails];
  const stages: MutableStage[] = state.stages.map(stage => ({ ...stage, doneWhen: [...stage.doneWhen], tasks: [...stage.tasks] }));
  let log = [...state.decisions];
  // ADR-359: the phases running before this edit; done and active phases keep their places, and no edit stops one.
  const wasActive = new Set(projectPlanActiveStageIds(state));
  let accepted = state.acceptedAt !== undefined;
  /** Set when the human starts the plan at a later phase, which accepts it. */
  let startedAt: string | undefined;
  const stageAt = (id: string): number => {
    const index = stages.findIndex(stage => stage.id === id);
    if (index < 0) throw new ProjectPlanError("PLAN_STAGE_NOT_FOUND");
    return index;
  };
  const editable = (stage: MutableStage): MutableStage => {
    if (stage.completion !== undefined) throw new ProjectPlanError("PLAN_STAGE_DONE");
    if (projectPlanStageReview(state, stage.id) !== undefined) throw new ProjectPlanError("PLAN_STAGE_IN_REVIEW");
    return stage;
  };
  const taskAt = (id: string): { stage: MutableStage; index: number } => {
    for (const stage of stages) {
      const index = stage.tasks.findIndex(task => task.id === id);
      if (index >= 0) return { stage, index };
    }
    throw new ProjectPlanError("PLAN_TASK_NOT_FOUND");
  };
  const unusedId = (id: string): void => {
    if (stages.some(stage => stage.id === id || stage.tasks.some(task => task.id === id))) throw new ProjectPlanError("PLAN_ID_DUPLICATE");
  };
  /**
   * New and moved phases go after Phase 0 and every done phase. ADR-359: never right before an active
   * phase that comes after the phase before it, which would stop it.
   */
  const insertionIndex = (before: string | undefined): number => {
    const index = before === undefined ? stages.length : stageAt(before);
    const lastFixed = stages.reduce((last, stage, position) => stage.completion !== undefined || position === 0 ? position : last, 0);
    const displaced = stages[index];
    if (index <= lastFixed || (displaced !== undefined && displaced.after === undefined && wasActive.has(displaced.id))) {
      throw new ProjectPlanError("PLAN_STAGE_POSITION_INVALID");
    }
    return index;
  };
  // A playbook is copied as the ordinary edits that add its phases and tasks, each validated as usual.
  const expanded = ops.flatMap((op): ProjectPlanEditOp[] => {
    if (op.op !== "applyPlaybook" && op.op !== "switchPlaybook") return [op];
    const playbook = projectPlaybook(op.playbookId);
    if (playbook === undefined) throw new ProjectPlanError("PLAN_PLAYBOOK_NOT_FOUND");
    return [op, ...projectPlaybookOps(playbook)];
  });
  for (const op of expanded) {
    // Only the human completes their own tasks (ADR-311 step 3).
    if ((op.op === "completeTask" || op.op === "startAt") && actor.kind !== "human") throw new ProjectPlanError("PLAN_HUMAN_DECISION_REQUIRED");
    // A playbook starts a plan: it is copied only while the plan holds Phase 0 alone, with no tasks.
    if (op.op === "applyPlaybook" && (accepted || stages.length !== 1 || stages[0]!.tasks.length > 0)) throw new ProjectPlanError("PLAN_NOT_EMPTY");
    if (actor.kind === "agent" && accepted && !AGENT_OPS_AFTER_ACCEPTANCE.has(op.op)) throw new ProjectPlanError("PLAN_CHANGE_NEEDS_PROPOSAL");
    switch (op.op) {
      case "setGoal":
        goal = op.goal;
        if (op.guardrails !== undefined) guardrails = [...op.guardrails];
        break;
      case "addStage": {
        unusedId(op.id);
        stages.splice(insertionIndex(op.before), 0, { id: op.id, title: op.title, goal: op.goal ?? "", doneWhen: [...op.doneWhen ?? []],
          gate: op.gate ?? "human", ...(op.gate === "human" ? { explicitReview: true as const } : {}),
          roundLimit: op.roundLimit ?? DEFAULT_PLAN_ROUND_LIMIT, tasks: [], ...(op.after === undefined ? {} : { after: [...op.after] }) });
        break;
      }
      case "updateStage": {
        // A phase's name is only a label, so any phase may be renamed; a done phase's goal, done-when and order stay as they were.
        const stage = op.goal === undefined && op.doneWhen === undefined && op.after === undefined ? stages[stageAt(op.stageId)]! : editable(stages[stageAt(op.stageId)]!);
        if (op.title !== undefined) stage.title = op.title;
        if (op.goal !== undefined) stage.goal = op.goal;
        if (op.doneWhen !== undefined) stage.doneWhen = [...op.doneWhen];
        if (op.after !== undefined) stage.after = [...op.after];
        break;
      }
      case "moveStage": {
        const index = stageAt(op.stageId);
        const stage = editable(stages[index]!);
        if (wasActive.has(stage.id)) throw new ProjectPlanError("PLAN_STAGE_ACTIVE");
        if (op.before === stage.id) throw new ProjectPlanError("PLAN_STAGE_POSITION_INVALID");
        stages.splice(index, 1);
        stages.splice(insertionIndex(op.before), 0, stage);
        break;
      }
      case "removeStage": {
        const index = stageAt(op.stageId);
        const stage = editable(stages[index]!);
        if (wasActive.has(stage.id)) throw new ProjectPlanError("PLAN_STAGE_ACTIVE");
        stages.splice(index, 1);
        // ADR-359: the phases that came after it no longer wait for it.
        for (const other of stages) if (other.after?.includes(stage.id)) other.after = other.after.filter(id => id !== stage.id);
        break;
      }
      case "setGate": {
        const stage = editable(stages[stageAt(op.stageId)]!);
        if (stage.id === PLANNING_STAGE_ID && op.gate !== "human") throw new ProjectPlanError("PLAN_GATE_FIXED");
        stage.gate = op.gate;
        if (op.gate === "human") stage.explicitReview = true;
        else delete stage.explicitReview;
        break;
      }
      case "setLoop":
        editable(stages[stageAt(op.stageId)]!).roundLimit = op.roundLimit;
        break;
      case "addTask": {
        const stage = editable(stages[stageAt(op.stageId)]!);
        unusedId(op.id);
        if (stage.tasks.length >= PROJECT_PLAN_LIMITS.tasksPerStage) throw new ProjectPlanError("PLAN_TOO_MANY_TASKS");
        stage.tasks.push(withChoices({ id: op.id, title: op.title, owner: op.owner ?? "team", doneWhen: op.doneWhen ?? "", after: [...op.after ?? []],
          ...(op.owner === "you" ? { yoursSince: at } : {}) }, op.choices));
        assertTaskOrder(stage);
        break;
      }
      case "updateTask": {
        const { stage, index } = taskAt(op.taskId);
        editable(stage);
        const task = stage.tasks[index]!;
        if (task.done !== undefined) throw new ProjectPlanError("PLAN_TASK_DONE");
        const { yoursSince: _since, ...rest } = task;
        // ADR-337: a task handed to the human starts its wait now; one handed away no longer waits on them.
        const yours = op.owner === undefined || op.owner === task.owner ? task : op.owner === "you" ? { ...rest, yoursSince: at } : rest;
        stage.tasks[index] = withChoices({ ...yours, ...(op.title === undefined ? {} : { title: op.title }), ...(op.owner === undefined ? {} : { owner: op.owner }),
          ...(op.doneWhen === undefined ? {} : { doneWhen: op.doneWhen }), ...(op.after === undefined ? {} : { after: [...op.after] }) }, op.choices);
        assertTaskOrder(stage);
        break;
      }
      case "moveTask": {
        const { stage, index } = taskAt(op.taskId);
        const target = editable(stages[stageAt(op.stageId)]!);
        editable(stage);
        if (stage.tasks[index]!.done !== undefined) throw new ProjectPlanError("PLAN_TASK_DONE");
        if (op.before === op.taskId) throw new ProjectPlanError("PLAN_TASK_POSITION_INVALID");
        let [task] = stage.tasks.splice(index, 1);
        // Within its phase a task keeps its order; in another phase it starts without one.
        if (target !== stage) {
          if (target.tasks.length >= PROJECT_PLAN_LIMITS.tasksPerStage) throw new ProjectPlanError("PLAN_TOO_MANY_TASKS");
          stage.tasks = withoutAfter(stage.tasks, op.taskId);
          task = { ...task!, after: [], ...(task!.owner === "you" ? { yoursSince: at } : {}) };
        }
        const position = op.before === undefined ? target.tasks.length : target.tasks.findIndex(({ id }) => id === op.before);
        if (position < 0) throw new ProjectPlanError("PLAN_TASK_POSITION_INVALID");
        target.tasks.splice(position, 0, task!);
        break;
      }
      case "removeTask": {
        const { stage, index } = taskAt(op.taskId);
        editable(stage);
        stage.tasks.splice(index, 1);
        stage.tasks = withoutAfter(stage.tasks, op.taskId);
        break;
      }
      case "recordDecision":
        log = decisions(log, { at, by: actor.kind, text: op.text });
        break;
      case "completeTask": {
        const { stage, index } = taskAt(op.taskId);
        editable(stage);
        const task = stage.tasks[index]!;
        if (task.owner !== "you") throw new ProjectPlanError("PLAN_TASK_NOT_YOURS");
        if (task.done !== undefined) throw new ProjectPlanError("PLAN_TASK_DONE");
        // ADR-337: the human's default closes it after their wait; the Agent continues on its own judgement.
        if (op.byDefault !== undefined) {
          if (!validDefault(op.byDefault) || op.choice !== undefined || op.note !== undefined) throw new ProjectPlanError("PLAN_EDIT_INVALID");
          stage.tasks[index] = { ...task, done: { at, byDefault: true } };
          break;
        }
        // A task with choices is completed by picking one of them; a task without choices takes none.
        if (task.choices === undefined ? op.choice !== undefined : op.choice === undefined || !task.choices.includes(op.choice)) {
          throw new ProjectPlanError("PLAN_CHOICE_INVALID");
        }
        stage.tasks[index] = { ...task, done: { at, ...(op.choice === undefined ? {} : { choice: op.choice }),
          ...(op.note === undefined || op.note === "" ? {} : { note: op.note }) } };
        break;
      }
      case "applyPlaybook":
        // Checked above; the edits that copy the playbook follow it.
        break;
      case "switchPlaybook": {
        // Only a draft switches: once Phase 0 is approved, the plan is agreed and changes as usual.
        if (accepted) throw new ProjectPlanError("PLAN_ALREADY_ACCEPTED");
        if (projectPlanReviews(state).length > 0) throw new ProjectPlanError("PLAN_STAGE_IN_REVIEW");
        // Back to Phase 0 as a plan starts; the edits that copy the new playbook follow.
        stages.splice(0, stages.length, { ...planningStage(), doneWhen: [...planningStage().doneWhen], tasks: [] });
        log = decisions(log, { at, by: actor.kind, text: bounded(`Switched the plan to the ${projectPlaybook(op.playbookId)?.title ?? op.playbookId} playbook.`,
          PROJECT_PLAN_LIMITS.decision) });
        break;
      }
      case "startAt": {
        // A plan starts in Phase 0; a project already underway may start at a later phase instead.
        if (accepted) throw new ProjectPlanError("PLAN_ALREADY_ACCEPTED");
        if (projectPlanReviews(state).length > 0) throw new ProjectPlanError("PLAN_STAGE_IN_REVIEW");
        const index = stageAt(op.stageId);
        if (index === 0) throw new ProjectPlanError("PLAN_STAGE_POSITION_INVALID");
        // The earlier phases were done before the plan: they keep only their answered tasks.
        for (const stage of stages.slice(0, index)) {
          const kept = new Set(stage.tasks.filter(task => task.done !== undefined).map(({ id }) => id));
          stage.tasks = stage.tasks.filter(({ id }) => kept.has(id)).map(task => ({ ...task, after: task.after.filter(id => kept.has(id)) }));
          stage.completion = { at, by: "human", summary: "Done before the plan started.", artifacts: [] };
        }
        accepted = true;
        startedAt = at;
        log = decisions(log, { at, by: "human", text: bounded(`Started the plan at Phase ${index}: ${stages[index]!.title}; the phases before it were done before the plan.`,
          PROJECT_PLAN_LIMITS.decision) });
        break;
      }
    }
  }
  // ADR-359: a phase comes after earlier phases only, each named once; Phase 0 comes after none.
  const earlier = new Set<string>();
  for (const stage of stages) {
    const after = stage.after;
    if (after !== undefined && (earlier.size === 0 || new Set(after).size !== after.length || after.some(id => !earlier.has(id)))) {
      throw new ProjectPlanError("PLAN_STAGE_AFTER_INVALID");
    }
    earlier.add(stage.id);
  }
  // A playbook applied or switched to is the plan's origin as of this version.
  const origin = [...ops].reverse().find(op => op.op === "applyPlaybook" || op.op === "switchPlaybook");
  // The phases the edit started, such as one added to a finished plan or one whose prerequisites are now done, begin their rounds now.
  const next = settle(state, { ...state, goal, guardrails, stages, decisions: log,
    ...(startedAt === undefined ? {} : { acceptedAt: startedAt }),
    ...(origin === undefined || (origin.op !== "applyPlaybook" && origin.op !== "switchPlaybook") ? {}
      : { playbook: { id: origin.playbookId, version: state.version + 1 } }) }, projectPlanReviews(state), at);
  // ADR-359: no edit stops a phase that is running; only approval or the Agent's gate finishes one.
  const nowActive = new Set(projectPlanActiveStageIds(next));
  for (const stage of next.stages) {
    if (wasActive.has(stage.id) && stage.completion === undefined && !nowActive.has(stage.id)) throw new ProjectPlanError("PLAN_STAGE_ACTIVE");
  }
  return next;
}

/** A task may come only after other tasks of its own phase, without cycles. */
function assertTaskOrder(stage: MutableStage): void {
  const ids = new Set(stage.tasks.map(({ id }) => id));
  for (const task of stage.tasks) {
    if (task.after.length > PROJECT_PLAN_LIMITS.after || new Set(task.after).size !== task.after.length ||
      task.after.some(id => id === task.id || !ids.has(id))) throw new ProjectPlanError("PLAN_TASK_ORDER_INVALID");
  }
  const byId = new Map(stage.tasks.map(task => [task.id, task]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new ProjectPlanError("PLAN_TASK_ORDER_INVALID");
    visiting.add(id);
    for (const after of byId.get(id)?.after ?? []) visit(after);
    visiting.delete(id);
    done.add(id);
  };
  for (const task of stage.tasks) visit(task.id);
}

/** Only a You task offers choices, so handing a task to the Agent or the team drops them; an empty list removes them. */
function withChoices(task: ProjectPlanTask, choices: readonly string[] | undefined): ProjectPlanTask {
  const { choices: current, ...rest } = task;
  if (choices !== undefined && choices.length > 0 && rest.owner !== "you") throw new ProjectPlanError("PLAN_CHOICES_INVALID");
  const next = rest.owner !== "you" ? undefined : choices === undefined ? current : choices.length === 0 ? undefined : [...choices];
  return next === undefined ? rest : { ...rest, choices: next };
}

/** What a human edit changed, one line per operation, in plan terms the Agent reads (ADR-311 step 3). */
function changeSummary(current: ProjectPlanState | undefined, ops: readonly ProjectPlanEditOp[], after: ProjectPlanState): string {
  const playbookTitle = (id: string) => projectPlaybook(id)?.title ?? id;
  if (current === undefined) {
    const tasks = after.stages.reduce((sum, stage) => sum + stage.tasks.length, 0);
    const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
    const playbook = ops.find(op => op.op === "applyPlaybook" || op.op === "switchPlaybook");
    const from = playbook?.op === "applyPlaybook" || playbook?.op === "switchPlaybook" ? ` from the ${playbookTitle(playbook.playbookId)} playbook` : "";
    const start = ops.find(op => op.op === "startAt");
    const at = start?.op === "startAt" ? ` It starts at ${projectPlanPhaseLabel(after, start.stageId)}; the phases before it count as done.` : "";
    return bounded(oneLine(`Started a plan${from} with ${count(after.stages.length, "phase")} and ${count(tasks, "task")}.${at}${after.goal ? ` Goal: ${after.goal}` : ""}`),
      PROJECT_PLAN_LIMITS.change);
  }
  const task = (id: string) => `“${(projectPlanTask(current, id) ?? projectPlanTask(after, id))?.task.title ?? id}”`;
  // ADR-359: the phases a phase now comes after; none named means Phase 0 alone.
  const phases = (ids: readonly string[]) => ids.length === 0 ? "Phase 0 alone" : ids.map(id => projectPlanPhaseLabel(after, id)).join(", ");
  const lines = ops.map((op): string => {
    switch (op.op) {
      case "setGoal":
        return `Goal: ${op.goal}${op.guardrails === undefined ? "" : `; guardrails: ${op.guardrails.join("; ") || "none"}`}`;
      case "addStage": return `Added ${projectPlanPhaseLabel(after, op.id)}${op.after === undefined ? "" : `, after ${phases(op.after)}`}`;
      case "updateStage":
        if (op.title !== undefined && op.goal === undefined && op.doneWhen === undefined && op.after === undefined) {
          return `Renamed ${projectPlanPhaseLabel(current, op.stageId)} to “${op.title}”`;
        }
        return `Changed ${projectPlanPhaseLabel(after, op.stageId)}: ${[
        ...(op.title === undefined ? [] : ["title"]), ...(op.goal === undefined ? [] : ["goal"]),
        ...(op.doneWhen === undefined ? [] : ["done-when"]), ...(op.after === undefined ? [] : [`now after ${phases(op.after)}`])].join(", ") || "nothing"}`;
      case "moveStage":
        return `Moved ${projectPlanPhaseLabel(after, op.stageId)}${op.before === undefined ? " to the end" : ` before ${projectPlanPhaseLabel(after, op.before)}`}`;
      case "removeStage": return `Removed ${projectPlanPhaseLabel(current, op.stageId)}`;
      case "setGate":
        return `${projectPlanPhaseLabel(after, op.stageId)} ${op.gate === "human" ? "needs the human's approval" : "is finished by the Agent's submission"}`;
      case "setLoop": return `${projectPlanPhaseLabel(after, op.stageId)} allows ${op.roundLimit} ${op.roundLimit === 1 ? "round" : "rounds"}`;
      case "addTask":
        return `Added ${task(op.id)} to ${projectPlanPhaseLabel(after, op.stageId)} (owner: ${op.owner ?? "team"}${op.choices === undefined ? "" : `; choices: ${op.choices.join(", ")}`})`;
      case "updateTask": return `Changed ${task(op.taskId)}: ${[
        ...(op.title === undefined ? [] : [`renamed to “${op.title}”`]), ...(op.owner === undefined ? [] : [`owner: ${op.owner}`]),
        ...(op.doneWhen === undefined ? [] : [`done when: ${op.doneWhen || "not stated"}`]),
        ...(op.after === undefined ? [] : [`after: ${op.after.map(task).join(", ") || "nothing"}`]),
        ...(op.choices === undefined ? [] : [`choices: ${op.choices.join(", ") || "none"}`])].join("; ") || "nothing"}`;
      case "moveTask": {
        const elsewhere = projectPlanTask(current, op.taskId)?.stage.id !== op.stageId;
        return `Moved ${task(op.taskId)}${elsewhere ? ` to ${projectPlanPhaseLabel(after, op.stageId)}` : ""}${
          op.before === undefined ? elsewhere ? "" : " to the end of its phase" : ` before ${task(op.before)}`}`;
      }
      case "removeTask": return `Removed ${task(op.taskId)}`;
      case "recordDecision": return `Decided: ${op.text}`;
      case "completeTask":
        if (op.byDefault !== undefined) return `${noAnswer(op.byDefault)} on ${task(op.taskId)}, so it was closed by default. Continue on your own judgement`;
        return `${op.choice === undefined ? `Done: ${task(op.taskId)}` : `Answered ${task(op.taskId)}: ${op.choice}`}${op.note === undefined || op.note === "" ? "" : ` (${op.note})`}`;
      case "applyPlaybook":
        return `Started the plan from the ${playbookTitle(op.playbookId)} playbook: ${after.stages.map(stage => stage.title).join(", ")}`;
      case "switchPlaybook":
        return `Switched the plan${current.playbook === undefined ? "" : ` from the ${playbookTitle(current.playbook.id)} playbook`} to the ${
          playbookTitle(op.playbookId)} playbook: ${after.stages.map(stage => stage.title).join(", ")}`;
      case "startAt": return `Started the plan at ${projectPlanPhaseLabel(after, op.stageId)}; the phases before it count as done`;
    }
  }).map(line => { const one = oneLine(line); return /[.!?…]$/u.test(one) ? one : `${one}.`; });
  return bounded(lines.length === 1 ? lines[0]! : `Plan changes:\n${lines.map(line => `- ${line}`).join("\n")}`, PROJECT_PLAN_LIMITS.change);
}

/** Drops references to a task that left its phase. */
function withoutAfter(tasks: readonly ProjectPlanTask[], taskId: string): ProjectPlanTask[] {
  return tasks.map(task => task.after.includes(taskId) ? { ...task, after: task.after.filter(id => id !== taskId) } : task);
}

/** Appends a decision, keeping the newest entries. */
function decisions(current: readonly ProjectPlanDecision[], decision: ProjectPlanDecision): ProjectPlanDecision[] {
  return [...current, decision].slice(-PROJECT_PLAN_LIMITS.decisions);
}

/** ADR-337: a whole number of minutes the human waited, as the limit allows. */
function validDefault(value: ProjectPlanDefault): boolean {
  return !value.oneShot && Number.isSafeInteger(value.minutes) && value.minutes >= 1 && value.minutes <= 10_080;
}

/** ADR-337: how a decision made by default begins. */
function noAnswer(value: ProjectPlanDefault): string {
  return `No answer in ${value.minutes === 1 ? "1 minute" : `${value.minutes} minutes`}`;
}

/** "Phase N: title" for decision lines. */
function phaseName(state: ProjectPlanState, stage: ProjectPlanStage): string {
  return projectPlanPhaseLabel(state, stage.id);
}

/** Collapses line breaks for one-line decision entries. */
function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ");
}

/** Shortens generated decision text to its limit. */
function bounded(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

/** Wraps a transition in the common event envelope. */
function transition(action: ProjectPlanAction, previousVersion: number, state: ProjectPlanState, change?: string): ProjectPlanTransition {
  return { type: PROJECT_PLAN_EVENT_SCHEMA, action, previousVersion, state, ...(change === undefined ? {} : { change }) };
}

/** Requires a plain object. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  return value as Record<string, unknown>;
}

/** Trimmed text within its limit: single-line unless allowed, and blank only where allowed. */
function text(value: unknown, max: number, allowEmpty = false, multiline = false): string {
  if (typeof value !== "string" || value.includes("\0") || (!multiline && /[\r\n]/u.test(value))) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  const trimmed = value.trim();
  if (!trimmed && !allowEmpty) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  if (trimmed.length > max) throw new ProjectPlanError("PLAN_TEXT_TOO_LONG");
  return trimmed;
}

/** A bounded list of nonblank lines. */
function texts(value: unknown, count: number, max: number): string[] {
  if (!Array.isArray(value) || value.length > count) throw new ProjectPlanError("PLAN_EDIT_INVALID");
  return value.map(item => text(item, max));
}

/** Done-when lines are at most 80 characters each (ADR-312). */
function doneWhenLines(value: unknown): string[] {
  return texts(value, PROJECT_PLAN_LIMITS.doneWhenLines, PROJECT_PLAN_LIMITS.doneWhen);
}

/** Short lowercase identifiers, such as phase-1 or ash-sheet. */
function planId(value: unknown): string {
  if (typeof value !== "string" || !PLAN_ID.test(value)) throw new ProjectPlanError("PLAN_ID_INVALID");
  return value;
}

/** Task ids of the same phase this task comes after. */
function afterIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > PROJECT_PLAN_LIMITS.after) throw new ProjectPlanError("PLAN_TASK_ORDER_INVALID");
  return value.map(planId);
}

/** ADR-359: the earlier phases a phase comes after; which ones exist and come earlier is checked when the edit applies. */
function stageAfterIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ProjectPlanError("PLAN_STAGE_AFTER_INVALID");
  return value.map(planId);
}

/**
 * Puts `current` in `desired` order with the fewest moves: the longest run already in order
 * stays, preferring a run that keeps what cannot move, and each other item goes right before
 * the item after it in `desired`, or to the end.
 */
function arrange(current: readonly string[], desired: readonly string[], fixed: (id: string) => boolean,
  move: (id: string, before: string | undefined) => void): void {
  const rank = new Map(desired.map((id, index) => [id, index]));
  const sequence = current.filter(id => rank.has(id));
  const runs: { readonly length: number; readonly fixed: number; readonly previous: number }[] = [];
  const better = (a: { readonly length: number; readonly fixed: number }, b: { readonly length: number; readonly fixed: number }) =>
    a.length > b.length || (a.length === b.length && a.fixed > b.fixed);
  sequence.forEach((id, index) => {
    const own = fixed(id) ? 1 : 0;
    let run = { length: 1, fixed: own, previous: -1 };
    for (let before = 0; before < index; before += 1) {
      if (rank.get(sequence[before]!)! > rank.get(id)!) continue;
      const candidate = { length: runs[before]!.length + 1, fixed: runs[before]!.fixed + own, previous: before };
      if (better(candidate, run)) run = candidate;
    }
    runs.push(run);
  });
  let last = -1;
  runs.forEach((run, index) => { if (last < 0 || better(run, runs[last]!)) last = index; });
  const stay = new Set<string>();
  for (let index = last; index >= 0; index = runs[index]!.previous) stay.add(sequence[index]!);
  for (let index = desired.length - 1; index >= 0; index -= 1) if (!stay.has(desired[index]!)) move(desired[index]!, desired[index + 1]);
}

/** Reads outline text: a goal line, phase lines and indented or bulleted task lines, each task with an optional owner mark. */
function parseOutline(value: unknown): { readonly goal?: string; readonly phases: readonly { readonly title: string;
  readonly tasks: { readonly title: string; readonly owner?: ProjectPlanOwner }[] }[] } {
  if (typeof value !== "string" || value.length > PROJECT_PLAN_LIMITS.outline || value.includes("\0")) throw new ProjectPlanError("PLAN_OUTLINE_INVALID");
  let goal: string | undefined;
  const phases: { title: string; tasks: { title: string; owner?: ProjectPlanOwner }[] }[] = [];
  for (const raw of value.split(/\r?\n/u)) {
    if (raw.trim() === "") continue;
    const task = /^(?:\s+|\s*[-*•]\s)/u.test(raw);
    const line = raw.trim().replace(/^[-*•]\s+/u, "");
    if (!task) {
      const goalLine = /^goal\s*:\s*(.*)$/iu.exec(line);
      if (goalLine !== null && goal === undefined && phases.length === 0) {
        goal = goalLine[1]!.trim() === "" ? "" : text(goalLine[1], PROJECT_PLAN_LIMITS.goal);
        continue;
      }
      phases.push({ title: text(line.replace(/^phase\s+\d+\s*[:.)-]\s*/iu, ""), PROJECT_PLAN_LIMITS.title), tasks: [] });
      continue;
    }
    const phase = phases.at(-1);
    if (phase === undefined) throw new ProjectPlanError("PLAN_OUTLINE_INVALID");
    if (phase.tasks.length >= PROJECT_PLAN_LIMITS.tasksPerStage) throw new ProjectPlanError("PLAN_TOO_MANY_TASKS");
    const mark = /\s*\((you|agent|team)\)$/iu.exec(line);
    phase.tasks.push({ title: text(mark === null ? line : line.slice(0, mark.index), PROJECT_PLAN_LIMITS.title),
      ...(mark === null ? {} : { owner: mark[1]!.toLocaleLowerCase() as ProjectPlanOwner }) });
  }
  return { ...(goal === undefined ? {} : { goal }), phases };
}

/** Two to six distinct short choices; on an update an empty list removes them. */
function choiceList(value: unknown, mayClear: boolean): string[] {
  if (!Array.isArray(value) || value.length > PROJECT_PLAN_LIMITS.choices || (value.length < 2 && !(mayClear && value.length === 0))) {
    throw new ProjectPlanError("PLAN_CHOICES_INVALID");
  }
  const choices = value.map(item => text(item, PROJECT_PLAN_LIMITS.choice));
  if (new Set(choices).size !== choices.length) throw new ProjectPlanError("PLAN_CHOICES_INVALID");
  return choices;
}

/** Who approves a phase. */
function gate(value: unknown): ProjectPlanGate {
  if (value !== "human" && value !== "agent") throw new ProjectPlanError("PLAN_EDIT_INVALID");
  return value;
}

/** Who owns a task: you, the Agent or the team of subagents. */
function owner(value: unknown): ProjectPlanOwner {
  if (value !== "you" && value !== "agent" && value !== "team") throw new ProjectPlanError("PLAN_EDIT_INVALID");
  return value;
}

/** Rounds per visit to a phase, 1 to 10. */
function roundLimit(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > PROJECT_PLAN_LIMITS.roundLimit) {
    throw new ProjectPlanError("PLAN_ROUND_LIMIT_INVALID");
  }
  return value as number;
}
