/** Summarize outstanding local decisions without starting approvals or changing project state. */
import type { ProjectDecision, ProjectDecisionInbox, ProjectToolPermissionSummary } from "@orchestra/schemas/wire/tool-permissions";
import { projectPlanReviews, type ProjectJiraProjection, type ProjectPlanState } from "../../domain/index.js";
import type { AgentQuestionProjection } from "./project-room.js";

const label = (text: string) => Array.from(text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/gu, " ").trim())
  .slice(0, 120).join("");

/** A small local-only index. Never copy command lines, paths, answer choices, or permission details into it. */
export function projectDecisionInbox(input: {
  projectId: string;
  paused: boolean;
  plan?: ProjectPlanState | undefined;
  assetApprovalCount?: number;
  yourTasks: readonly { id: string; title: string }[];
  questions: readonly AgentQuestionProjection[];
  tasks: ProjectJiraProjection["items"];
  needsYou: ReadonlySet<string>;
  permissions: readonly ProjectToolPermissionSummary[];
  deadlines: readonly { kind: string; id: string; decidesAt: string; immediate?: boolean }[];
  agentName: (id?: string) => string | undefined;
}): ProjectDecisionInbox {
  const { projectId, paused, plan } = input;
  const items: ProjectDecision[] = [];
  const deadlines = new Map(input.deadlines.map(wait => [wait.kind + "/" + wait.id, wait]));
  function add(kind: ProjectDecision["kind"], id: string, title: string, owner?: string, permission?: ProjectToolPermissionSummary) {
    const deadline = permission ? permission.autoApproveAt ?? permission.expiresAt : paused ? undefined : deadlines.get(kind + "/" + id)?.decidesAt;
    const name = owner && label(owner);
    items.push({ kind, id, title: label(title) || "Open request", ...(name ? { owner: name } : {}),
      ...(deadline ? { deadline } : {}), ...(permission && !permission.autoApproveAt ? { expires: true } : {}) });
  }
  if (plan) {
    for (const review of projectPlanReviews(plan)) {
      // Pausing hides deadlines but leaves One shot responsible for the same approvals on resume.
      if (deadlines.get("review/" + review.approvalId)?.immediate === true) continue;
      add("review", review.approvalId, plan.stages.find(stage => stage.id === review.stageId)?.title ?? review.summary, input.agentName());
    }
    if (plan.proposal) add("proposal", plan.proposal.id, plan.proposal.summary, input.agentName());
  }
  for (const question of input.questions) add("question", question.questionId, question.question, input.agentName());
  for (const task of input.tasks) {
    const kind = task.takeover ? "takeover" : input.needsYou.has(task.id) ? "recovery" : undefined;
    if (kind) add(kind, task.id, task.title, input.agentName(task.assignedTo?.id));
  }
  for (const task of input.yourTasks) add("task", task.id, task.title, "You");
  for (const permission of input.permissions) {
    const task = input.tasks.find(item => item.id === permission.workItemId);
    add("permission", permission.permissionId, [permission.tool, task?.title].filter(Boolean).join(" · "),
      input.agentName(permission.agentId), permission);
  }
  if (!items.length && input.assetApprovalCount && input.assetApprovalCount > 0) {
    const count = input.assetApprovalCount;
    items.push({ kind: "assets", id: "assets", title: count === 1 ? "1 draft ready for review" : count + " drafts ready for review" });
  }
  return { projectId, paused, items };
}
