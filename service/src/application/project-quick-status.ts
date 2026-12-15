/**
 * ADR-379, ADR-408: the project status that `/status` opens above the message box. It is written from the current project view
 * and the Agent's turn queue alone: it uses no model, posts nothing, wakes no one, and stores or decides nothing. A Task reads
 * as done only when its lifecycle says so (UI-131), and every wait carries the reason the project view projects (UI-132).
 */
import type { AgentActivityTask, ProjectCockpitProjection, ProjectWorkspaceTeam, StatusAnswerItem, StatusAnswerSection, StatusAnswerView,
  WorkHierarchyItem } from "@orchestra/schemas/wire";
import type { ManagerAttentionSourceKind } from "./manager-attention-service.js";

/** What the quick status reads; every part comes from the project view or the Agent's turn queue. */
export interface QuickStatusInput {
  readonly projectId: string;
  readonly asOf: string;
  /** The human's words after /status; the Tasks they name by key or title come first. */
  readonly question?: string;
  /** False while the project is paused: its Agent and subagents take no turns. */
  readonly running: boolean;
  readonly projection: Pick<ProjectCockpitProjection, "workHierarchy" | "agentQuestions" | "workspaceTeam" | "managerCommunication" |
    "agentActivity" | "startupRecovery" | "humanWaitDefaults">;
  /** The Agent's running turns, at most one per session. */
  readonly turns?: readonly QuickStatusTurn[];
  /** ADR-391/393: the Agent has a conversation with the human and a project coordination, and the status names each. */
  readonly concurrentSessions?: boolean;
  /**
   * Turns waiting for the Agent (ADR-377/393): messages for the conversation (`human`), the human's requests and decisions for
   * coordination (`forYou`, which run before its other wake-ups) and coordination's other wake-ups (`routine`).
   */
  readonly queued: { readonly human: number; readonly forYou?: number; readonly routine: number };
  /** The Agent's latest stopped turn: when it continues on its own, or no time while it waits for the human's Retry (ADR-373). */
  readonly stoppedTurn?: { readonly continueAt?: string };
}

/** One running Agent turn: its session, what woke it, whether the human waits on it, and when it started. */
export interface QuickStatusTurn {
  readonly sessionKind?: "human" | "project";
  readonly trigger: ManagerAttentionSourceKind;
  readonly answersHuman: boolean;
  readonly startedAt: string;
}

type TaskBucket = "needsYou" | "stuck" | "working" | "review" | "waiting";

/** Lines each part shows before it counts the rest. */
const SECTION_ITEMS = 8;
/** Tasks the question can name. */
const FOCUS_ITEMS = 5;

/** What the Agent's running turn is about, by the wake-up that started it. */
const DOING: Readonly<Record<ManagerAttentionSourceKind, string>> = {
  humanMessage: "answering you",
  projectHandoff: "working on your request",
  replyReconciliation: "updating the conversation",
  consultantUpdate: "reading a subagent's update",
  commandReceipt: "checking the result of a command",
  reconciliation: "continuing a turn that stopped",
  managerTurnFailure: "continuing a turn that stopped",
  requestSettled: "reviewing a finished request",
  taskSettled: "checking in on a finished Task",
  agentMerge: "merging finished work",
};

/** The Work view's lifecycle in the app's words. */
const STATE_WORDS: Readonly<Record<string, string>> = {
  BACKLOG: "not started", READY: "ready", CLAIMED: "starting", IN_PROGRESS: "working", VERIFYING: "checking",
  RESOLVED: "submitted", CLOSED: "done", CANCELLED: "cancelled",
};

/** A recorded wait in plain words. */
const WAIT_WORDS: Readonly<Record<string, string>> = {
  DEPENDENCY: "waiting for another Task", WORK_ITEM: "waiting for another Task", REVIEW: "waiting for review",
  APPROVAL: "waiting for approval", USER_INPUT: "waiting for an answer", EXTERNAL_SYSTEM: "waiting for an outside system",
  TIME: "waiting until later", CAPACITY: "waiting for a free subagent", HANDOFF: "being handed over",
  RECONCILIATION: "being reconciled",
};

const STUCK_ATTENTION = new Set(["BLOCKED", "ESCALATED", "STALE"]);
/** Words a status question uses that name no Task. */
const COMMON_WORDS = new Set(["about", "after", "agent", "again", "all", "and", "any", "are", "btw", "but", "can", "did", "does", "doing",
  "done", "for", "from", "going", "got", "has", "have", "how", "into", "its", "just", "now", "on", "our", "still", "status", "task",
  "tasks", "that", "the", "then", "there", "this", "was", "what", "whats", "when", "where", "which", "who", "why", "will", "with",
  "work", "working", "you", "your"]);

/** Write the quick status for one project from its current view and the Agent's turn queue. */
export function renderQuickStatus(input: QuickStatusInput): StatusAnswerView {
  const { projection } = input;
  const tasks = (projection.workHierarchy?.items ?? []).filter(item => item.level === "task");
  const open = tasks.filter(item => item.state !== "CLOSED" && item.state !== "CANCELLED");
  const openIds = new Set(open.map(({ id }) => id));
  const keys = new Map(tasks.map(({ id, key }) => [id, key]));
  const activity = new Map((projection.agentActivity?.agents ?? []).flatMap(entry => entry.tasks.map(task => [task.id, task] as const)));
  const owner = ownerName(projection.workspaceTeam);
  /** One Task's line: key, title, owner and what holds it. */
  const line = (item: WorkHierarchyItem, detail: string): StatusAnswerItem =>
    ({ text: clip(`${item.key} ${item.title.trim()} — ${owner(item)}, ${detail}`, 600), workItemId: item.id });
  /** A Task's place in the answer: open Tasks by what holds them, closed ones by their lifecycle. */
  const describe = (item: WorkHierarchyItem): { readonly bucket?: TaskBucket; readonly detail: string } => {
    if (!openIds.has(item.id)) return { detail: STATE_WORDS[item.state] ?? item.state.toLowerCase() };
    const task = activity.get(item.id);
    const status = classify(item, task, keys, openIds);
    if (!task?.timing) return status;
    const labels = { queue: "queued", admission: "slot held", activity: "since last activity", state: "in this state",
      report: "since report", wait: "waiting" };
    return { ...status, detail: `${status.detail} (${duration(task.timing.since, input.asOf)} ${labels[task.timing.basis]})` };
  };

  const buckets: Record<TaskBucket, StatusAnswerItem[]> = { needsYou: [], stuck: [], working: [], review: [], waiting: [] };
  for (const item of open) {
    const { bucket, detail } = describe(item);
    if (bucket !== undefined) buckets[bucket].push(line(item, detail));
  }

  const plan = projection.workHierarchy?.plan;
  // Only the exact approval One shot handles immediately can leave the human's inbox.
  const reviews = (plan?.reviews ?? (plan?.review === undefined ? [] : [plan.review])).filter(review =>
    !projection.humanWaitDefaults?.some(wait => wait.kind === "review" && wait.id === review.approvalId && wait.immediate === true));
  const needsYou: StatusAnswerItem[] = [
    ...(projection.agentQuestions ?? []).map(({ question }) => ({ text: clip(`The Agent asks: “${question.trim()}”`, 600) })),
    ...reviews.map(review => {
      const phase = plan?.phases.find(({ id }) => id === review.stageId);
      return { text: clip(phase === undefined ? "A phase waits for your review." : `Phase ${phase.number} “${phase.title.trim()}” waits for your review.`, 600) };
    }),
    ...(plan?.proposal === undefined ? [] : [{ text: clip(`The Agent proposes a plan change: ${plan.proposal.summary.trim()}`, 600) }]),
    ...(plan?.yourTasks ?? []).map(task => ({ text: clip(`Your task “${task.title.trim()}”: ${task.doneWhen.trim()}`, 600) })),
    ...(plan?.assetApprovalCount ? [{ text: `The plan requires approved assets. Review ${count(plan.assetApprovalCount, "draft", "drafts")} in Assets.` }] : []),
    ...buckets.needsYou,
  ];

  const focusItems = input.question === undefined ? [] : focus(input.question, tasks).map(item => line(item, describe(item).detail));
  const closed = tasks.length - open.length;
  const cancelled = tasks.filter(({ state }) => state === "CANCELLED").length;
  const closedItems: StatusAnswerItem[] = closed === 0 ? [] : [{ text: `${projection.workHierarchy?.truncated === true ? "At least " : ""}${
    count(closed - cancelled, "Task", "Tasks")} done${cancelled === 0 ? "" : `, ${cancelled} cancelled`}.` }];

  const sections = [
    section("focus", "About your question", focusItems, FOCUS_ITEMS),
    section("agent", "The Agent", agentItems(input).map(text => ({ text })), SECTION_ITEMS),
    section("needsYou", "Waiting on you", needsYou, SECTION_ITEMS),
    section("stuck", "Stuck", buckets.stuck, SECTION_ITEMS),
    section("working", "Working", buckets.working, SECTION_ITEMS),
    section("review", "Awaiting review", buckets.review, SECTION_ITEMS),
    section("waiting", "Waiting", buckets.waiting, SECTION_ITEMS),
    section("closed", "Closed", closedItems, SECTION_ITEMS),
  ].filter((part): part is StatusAnswerSection => part !== undefined);

  const counted = ([[buckets.working.length, "working"], [buckets.waiting.length, "waiting"], [buckets.review.length, "awaiting review"],
    [buckets.stuck.length, "stuck"]] as const).filter(([number]) => number > 0)
    .map(([number, label], index) => index === 0 ? `${count(number, "Task", "Tasks")} ${label}` : `${number} ${label}`);
  const work = open.length === 0 ? "No open Tasks." : counted.length === 0 ? `${count(open.length, "open Task", "open Tasks")}.` : `${counted.join(", ")}.`;
  const waitingOnYou = needsYou.length === 0 ? "" : ` ${needsYou.length} ${needsYou.length === 1 ? "thing needs" : "things need"} you.`;
  return { projectId: input.projectId, asOf: input.asOf, headline: clip(`${agentHeadline(input)} ${work}${waitingOnYou}`, 400),
    sections: sections as unknown as StatusAnswerView["sections"] };
}

/** The running turns, the conversation's first. */
function runningTurns(input: QuickStatusInput): readonly QuickStatusTurn[] {
  return [...input.turns ?? []].sort((left, right) => Number(left.sessionKind !== "human") - Number(right.sessionKind !== "human"));
}

/** Every turn waiting for the Agent, in either session. */
function waitingTurns(queued: QuickStatusInput["queued"]): number {
  return queued.human + (queued.forYou ?? 0) + queued.routine;
}

/** The Agent's state in one sentence. */
function agentHeadline(input: QuickStatusInput): string {
  if (!input.running) return "The project is paused.";
  const [first, second] = runningTurns(input);
  if (input.projection.managerCommunication?.state === "failed" && first === undefined) return "The Agent could not start.";
  if (first !== undefined) {
    return second === undefined ? `The Agent is ${doing(first, input)}.` : `The Agent is ${doing(first, input)} while coordination is ${doing(second, input)}.`;
  }
  return waitingTurns(input.queued) > 0 ? "The Agent is about to take its next turn." : "The Agent is idle.";
}

/** What the Agent is doing in each session, how long it has been at it, what waits for it, and how a stopped turn goes on. */
function agentItems(input: QuickStatusInput): string[] {
  const items: string[] = [];
  const { startupRecovery: startup, managerCommunication: communication } = input.projection;
  const turns = runningTurns(input);
  const sessions = input.concurrentSessions === true;
  if (!input.running) items.push("The project is paused, so the Agent and its subagents take no turns. Resume it to continue.");
  if (startup !== undefined && startup.status !== "ready") {
    items.push(startup.status === "failed" ? `Orchestra could not finish starting up${reason(startup.reasonCode)}.`
      : `Orchestra is starting up: ${startup.completedSteps} of ${startup.totalSteps} steps done.`);
  }
  for (const turn of turns) {
    const who = !sessions ? "The Agent is" : turn.sessionKind === "human" ? "Conversation:" : "Coordination:";
    items.push(`${who} ${doing(turn, input)} (for ${duration(turn.startedAt, input.asOf)}).`);
  }
  if (turns.length === 0) {
    if (communication?.state === "failed") {
      items.push(`The Agent could not start${reason(communication.reasonCode)}.${communication.retryAt === undefined ? ""
        : ` Orchestra tries again ${inAbout(communication.retryAt, input.asOf)}.`}`);
    } else if (communication?.state === "starting") items.push("The Agent is starting.");
    else if (input.running && waitingTurns(input.queued) === 0) items.push("The Agent is not working on anything right now.");
  }
  const forYou = input.queued.forYou ?? 0;
  if (sessions) {
    if (input.queued.human > 0) items.push(`${count(input.queued.human, "message", "messages")} of yours ${waits(input.queued.human)} for the conversation.`);
    if (forYou > 0) {
      items.push(`${count(forYou, "request or decision", "requests or decisions")} of yours ${waits(forYou)} for coordination; ${forYou === 1 ? "it runs" : "they run"
      } before its other wake-ups.`);
    }
    if (input.queued.routine > 0) {
      items.push(`${count(input.queued.routine, "other wake-up", "other wake-ups")} (finished Tasks, updates, reviews) ${waits(input.queued.routine)
      } for coordination${forYou > 0 ? " after yours" : ""}.`);
    }
  } else {
    // One session: every turn the human waits on runs first (ADR-377).
    const yours = input.queued.human + forYou;
    if (yours > 0) {
      items.push(`${count(yours, "message or decision", "messages or decisions")} of yours ${waits(yours)} for the Agent; ${yours === 1 ? "it runs" : "they run"
      } before its other wake-ups.`);
    }
    if (input.queued.routine > 0) {
      items.push(`${count(input.queued.routine, "other wake-up", "other wake-ups")} (finished Tasks, updates, reviews) ${waits(input.queued.routine)}${yours > 0 ? " after yours" : ""}.`);
    }
  }
  // A continuation already running is the stopped turn going on.
  const continuing = turns.some(turn => turn.trigger === "managerTurnFailure" || turn.trigger === "reconciliation");
  if (input.stoppedTurn !== undefined && !continuing) {
    items.push(input.stoppedTurn.continueAt === undefined ? "The Agent's last turn stopped before it finished and waits for your Retry."
      : `The Agent's last turn stopped before it finished; Orchestra continues it on its own ${inAbout(input.stoppedTurn.continueAt, input.asOf)}.`);
  }
  return items;
}

/** "waits" for one, "wait" for more. */
function waits(number: number): string {
  return number === 1 ? "waits" : "wait";
}

/**
 * The running turn in words; a turn the human's message joined says so. With two sessions, a human message the coordinator
 * runs is a decision the human made on something it asked or proposed (ADR-393).
 */
function doing(turn: QuickStatusTurn, input: Pick<QuickStatusInput, "concurrentSessions">): string {
  if (input.concurrentSessions === true && turn.sessionKind === "project" && turn.trigger === "humanMessage") return "acting on your decision";
  const base = DOING[turn.trigger] ?? "working";
  return turn.answersHuman && turn.trigger !== "humanMessage" && turn.trigger !== "projectHandoff" ? `${base} and answering you` : base;
}

/** Sort one open Task by what holds it, with the projected reason. */
function classify(item: WorkHierarchyItem, task: AgentActivityTask | undefined, keys: ReadonlyMap<string, string>,
  openIds: ReadonlySet<string>): { readonly bucket: TaskBucket; readonly detail: string } {
  const state = task?.execution !== "running" && (item.state === "IN_PROGRESS" || item.state === "CLAIMED")
    ? "assigned" : STATE_WORDS[item.state] ?? item.state.toLowerCase();
  if (task?.executionPhase === "paused") return { bucket: "waiting", detail: "paused until you resume this subagent" };
  if (task?.executionPhase === "profilePaused") return { bucket: "waiting", detail: "paused until you resume the profile" };
  if (item.recovery === "needsYou") return { bucket: "needsYou", detail: `${state}; every recovery step is used up, so you decide how it goes on` };
  if (item.takeover !== undefined) {
    return { bucket: "needsYou", detail: `${state}; the Agent asks to hand it to a fresh subagent: ${clip(item.takeover.reason.trim(), 240)}` };
  }
  if (item.assignedTo?.kind === "human") return { bucket: "needsYou", detail: `${state}; it is yours to do` };
  switch (task?.executionPhase) {
    case "localModel": return { bucket: "waiting", detail: "queued for a busy local model" };
    case "resource": return { bucket: "waiting", detail: "queued for a shared resource" };
    case "preparing": return { bucket: "waiting", detail: "Orchestra is preparing this Task" };
    case "starting": return { bucket: "waiting", detail: "the runtime is starting" };
    case "recovering": return { bucket: "waiting", detail: "Orchestra is recovering the turn automatically" };
    case "stopping": return { bucket: "waiting", detail: "the current turn is stopping" };
    case "managerReview": return { bucket: "review", detail: "submitted, awaiting the Agent’s review" };
    case "needsYou": return { bucket: "needsYou", detail: "automatic recovery is exhausted. Choose how to continue in chat" };
  }
  if (task?.execution === "queued") return { bucket: "waiting", detail: "queued for a free subagent slot" };
  if (task?.execution === "running") {
    const now = task.currentActivity?.label.trim();
    return { bucket: "working", detail: `${state}${now ? `: ${clip(now, 160)}` : ""}${item.overlay?.kind === "atRisk" ? " (at risk)" : ""}` };
  }
  const overlayReason = item.overlay?.reason.trim() || undefined;
  if (task?.report?.kind === "blocked") return { bucket: "stuck", detail: `blocked: ${clip(task.report.summary.trim(), 240)}` };
  if (item.overlay?.kind === "blocked" || item.overlay?.kind === "stale" || STUCK_ATTENTION.has(item.attention)) {
    const kind = item.overlay?.kind === "stale" || (item.overlay === undefined && item.attention === "STALE") ? "no recent progress" : "blocked";
    return { bucket: "stuck", detail: `${state}, ${kind}: ${clip(overlayReason ?? item.waitReason?.trim() ?? "no reason recorded", 240)}` };
  }
  if (item.state === "RESOLVED") return { bucket: "review", detail: "submitted, awaiting review" };
  if (task?.report?.kind === "question") return { bucket: "waiting", detail: `asked a question: ${clip(task.report.summary.trim(), 240)}` };
  if (task?.wait !== undefined) return { bucket: "waiting", detail: `${WAIT_WORDS[task.wait.kind] ?? "waiting"}: ${clip(task.wait.reason.trim(), 240)}` };
  if (item.state === "VERIFYING") return { bucket: "waiting", detail: "awaiting submission checks" };
  const after = task?.waitingFor?.map(({ id, title }) => keys.get(id) ?? title.trim()) ??
    item.dependencyWorkItemIds.filter(id => openIds.has(id)).map(id => keys.get(id) ?? id);
  if (after.length > 0) return { bucket: "waiting", detail: `starts after ${after.join(", ")}` };
  const waitReason = overlayReason ?? (item.waitReason?.trim() || undefined);
  if (waitReason !== undefined) return { bucket: "waiting", detail: `waiting: ${clip(waitReason, 240)}` };
  if (task?.retry !== undefined) return { bucket: "stuck", detail: "retry available in the agent’s activity" };
  if (item.state === "IN_PROGRESS" || item.state === "CLAIMED") return { bucket: "waiting", detail: "assigned, no running turn reported" };
  return { bucket: "waiting", detail: item.state === "READY" ? "ready to start" : state };
}

/** The Tasks a question names: by key first, otherwise by the most title words it shares. */
function focus(question: string, tasks: readonly WorkHierarchyItem[]): readonly WorkHierarchyItem[] {
  const named = tasks.filter(({ key }) => key.length > 0 &&
    new RegExp(`(?:^|[^\\p{L}\\p{N}-])${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(question));
  if (named.length > 0) return named.slice(0, FOCUS_ITEMS);
  const words = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter(word => !COMMON_WORDS.has(word));
  if (words.length === 0) return [];
  return tasks.map((item, index) => ({ item, index, shared: words.filter(word => item.title.toLowerCase().includes(word)).length }))
    .filter(({ shared }) => shared > 0)
    .sort((left, right) => right.shared - left.shared || left.index - right.index)
    .slice(0, FOCUS_ITEMS).map(({ item }) => item);
}

/** A Task's owner by team name: the Agent, the profile a subagent came from, or the human. */
function ownerName(team: ProjectWorkspaceTeam | undefined): (item: WorkHierarchyItem) => string {
  const names = new Map([...(team?.manager === undefined ? [] : [team.manager]), ...(team?.consultants ?? [])]
    .map(({ id, name }) => [id, name.trim()]));
  return item => {
    const assigned = item.assignedTo;
    if (assigned === null) return "no owner yet";
    if (assigned.kind === "human") return "you";
    return names.get(assigned.id) || names.get(assigned.id.split(".sub-")[0]!) || assigned.id;
  };
}

/** One part of the answer, or nothing when it has no lines. */
function section(kind: StatusAnswerSection["kind"], title: string, items: readonly StatusAnswerItem[], shown: number): StatusAnswerSection | undefined {
  if (items.length === 0) return undefined;
  return { kind, title, items: items.slice(0, shown) as unknown as StatusAnswerSection["items"],
    ...(items.length > shown ? { more: items.length - shown } : {}) };
}

/** A reason code, when there is one, in parentheses. */
function reason(code: string | undefined): string {
  return code === undefined || code.length === 0 ? "" : ` (${clip(code, 120)})`;
}

/** How long since `from`, in whole minutes or hours. */
function duration(from: string, asOf: string): string {
  const minutes = Math.floor(Math.max(0, Date.parse(asOf) - Date.parse(from)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "less than a minute";
  return minutes < 120 ? count(minutes, "minute", "minutes") : count(Math.floor(minutes / 60), "hour", "hours");
}

/** When `at` comes, from `asOf`. */
function inAbout(at: string, asOf: string): string {
  const minutes = Math.ceil((Date.parse(at) - Date.parse(asOf)) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return "now";
  return minutes === 1 ? "in under a minute" : `in about ${count(minutes, "minute", "minutes")}`;
}

/** A number with its noun. */
function count(number: number, one: string, many: string): string {
  return `${number} ${number === 1 ? one : many}`;
}

/** Keep a line within its bound, on one line. */
function clip(text: string, limit: number): string {
  const single = text.replace(/\s+/gu, " ").trim();
  return single.length <= limit ? single : `${single.slice(0, limit - 1).trimEnd()}…`;
}
