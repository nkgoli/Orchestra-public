/** Bind decorative movement to the same live execution and decision signals as Project progress. */
import { planAttention } from "../core/project-plan.js";
import { requiresSignIn } from "./ProviderSignIn.js";
import { chatFlyoutActions } from "./ChatActionFlyout.js";
import { currentManagerExecution } from "./AgentProgressLine.js";
import { managerSteerTarget } from "./factory-chat-projection.js";
import { firstProviderWait, recoveryHeading, taskExecutionGroup, usageLimitNote, withProviderLabel } from "./task-execution.js";
import type { ProjectJourneyInput } from "./use-project-journey.js";
import type { MotionState } from "./journey-motion/playback.js";

export type ActivityInput = Pick<ProjectJourneyInput, "projection" | "paused" | "resuming" | "unavailable" | "manager" | "projectId">
  & { readonly commands?: Pick<ProjectJourneyInput["commands"], "answerAgentQuestion" | "decideProjectPlan"> };

/** Match the first request Chat will show, including only its own service-issued deadline. */
function decision(input: ActivityInput) {
  const { workHierarchy: work, agentQuestions, humanWaitDefaults } = input.projection;
  const [first] = chatFlyoutActions(work?.plan, work?.items, agentQuestions, humanWaitDefaults);
  if (!first) return undefined;
  const { title, detail, id, ending } = (() => {
    switch (first.kind) {
      case "assets": return { title: first.title, detail: first.detail };
      case "review": return { title: "Review this phase", detail: first.review.summary, id: first.review.approvalId, ending: "Auto-approval at " };
      case "proposal": return { title: "Review the plan change", detail: first.proposal.summary, id: first.proposal.proposalId, ending: "Auto-acceptance at " };
      case "question": return { title: "A question for you", detail: first.question.question, id: first.question.questionId, ending: "Continues without an answer at " };
      case "task": return { title: "Your Task", detail: first.task.title, id: first.task.taskId, ending: "Continues without it at " };
      case "takeover": return { title: "Review a takeover", detail: first.item.title, id: first.item.usageLimit ? undefined : first.item.id, ending: "Auto-approval at " };
      case "recovery": return first.item.signInRequired || first.item.usageLimit
        ? { title: recoveryHeading(first.item),
          detail: first.item.title + " · " + usageLimitNote(first.item) }
        : { title: "Choose how to continue", detail: first.item.title };
    }
  })();
  const deadline = input.paused || input.resuming || input.unavailable || !id ? undefined
    : humanWaitDefaults?.find(d => d.kind === first.kind && d.id === id)?.decidesAt;
  // Only the first request may supply controls. A question behind a review must not answer in its place.
  const { answerAgentQuestion, decideProjectPlan } = input.commands ?? {};
  const reply = first.kind === "question" && answerAgentQuestion
    ? { kind: first.kind, key: first.key, question: first.question, send: answerAgentQuestion } as const
    : first.kind === "task" && first.task.choices?.length && work?.plan && decideProjectPlan
      ? { kind: first.kind, key: first.key, task: first.task, version: work.plan.version, send: decideProjectPlan } as const
      : undefined;
  const usage = first.kind === "recovery" && (first.item.signInRequired || first.item.usageLimit) ? first.item : undefined;
  return { title, detail, reply, usage, assets: first.kind === "assets", review: first.kind === "review" ? first.review : undefined,
    deadline: deadline && ending + new Date(deadline).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) };
}

/** The single question or Task choice that can be answered from a project screen. */
export type JourneyReply = NonNullable<NonNullable<ReturnType<typeof decision>>["reply"]>;

/** A queued assignment or saved progress line must never start the scene. No polling or project reads. */
export function journeyActivity(input: ActivityInput) {
  const { projection, manager, paused, resuming, unavailable } = input;
  const work = projection.workHierarchy;
  const tasks = (projection.agentActivity?.agents ?? []).flatMap(entry =>
    entry.tasks.map(task => ({ entry, task: withProviderLabel(task, entry.agent), state: taskExecutionGroup(task) })));
  const running = tasks.filter(row => row.state === "running");
  const queued = tasks.filter(row => row.state === "queued");
  const pending = decision(input);
  const attention = planAttention(work?.plan, projection.humanWaitDefaults);
  const inReview = work?.flow?.plan.state === "inReview" || work?.flow?.code.state === "inReview";
  const managerSignIn = !pending && projection.managerCommunication?.state === "failed" &&
    requiresSignIn(projection.managerCommunication.reasonCode);
  // Without its Manager the run cannot move on by itself. A scheduled start needs nothing from the person yet.
  const managerIssue = !pending && !managerSignIn && manager?.runtimeKind !== undefined &&
    projection.managerCommunication?.state === "failed" ? projection.managerCommunication : undefined;
  const waiting = managerSignIn || (managerIssue && !managerIssue.retryAt) || !!pending || tasks.some(row => row.state === "waitingOnYou") || attention.waiting > 0
    || (inReview && !attention.continuing);
  const continuing = !waiting && attention.continuing;
  const stopped = paused || unavailable || resuming;

  const feed = projection.agentActivity;
  const communication = projection.managerCommunication;
  const lead = feed?.agents.find(row => row.responsibility === "manager" && row.agent.id === manager?.id);
  const responding = manager?.runtimeKind !== undefined && (communication?.state === "responding" ||
    (!communication && lead?.status === "responding" && !!managerSteerTarget(projection, manager.id)));
  const working = !stopped && !waiting && (running.length > 0 || responding || continuing);

  // History can contain unmatched tool starts from earlier attempts. Use only the current
  // turn and the exact current activity of a running Task. A missing tool feed means normal motion.
  function toolRunning() {
    if (responding && currentManagerExecution(lead, communication).some(step =>
      step.kind === "toolActivity" && (step.status === "working" || (step.toolGroup?.runningCount ?? 0) > 0))) return true;
    return running.some(({ entry, task }) => {
      if (!task.currentActivity) return false;
      const agentId = task.control?.agentId ?? task.executionAgentId ?? entry.agent.id;
      return feed?.teamActivity?.entries.some(step => step.kind === "tool" && step.status === "working" &&
        step.agentId === agentId && step.occurredAt === task.currentActivity?.occurredAt);
    });
  }
  const motion: MotionState = !working ? "rest" : toolRunning() ? "tools" : "active";
  const providerWait = stopped || waiting || working ? undefined : firstProviderWait(tasks.map(row => row.task));
  return { tasks, running, queued, pending, managerSignIn, managerIssue, waiting: !!waiting, continuing, automaticStages: attention.automaticStages, stopped, working, motion, responding, providerWait };
}
