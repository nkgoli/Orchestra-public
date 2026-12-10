/**
 * ADR-375: the cockpit carries the project's live working set, and history loads when the human opens it, so
 * a long project always opens. A closed or cancelled Task travels as a summary whose details load from GET
 * /projects/:projectId/tasks/:workItemId; its thread travels empty and loads its newest page from the history
 * route. Counts stay within what the app accepts, and a projection still over its byte budget shortens its
 * messages first and its Task list last. Pure.
 */
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { ADJUSTABLE_LIMITS, type JsonObject, type ProjectJiraItem } from "../../domain/index.js";

/** The default byte budget (limits.json `projectViewMegabytes`); the app reads a cockpit response of at most 32 MiB (ADR-138). */
export const COCKPIT_PROJECTION_BUDGET_BYTES = ADJUSTABLE_LIMITS.projectViewMegabytes.default * 1024 * 1024;
/** The historical Task row budget; all open Tasks stay even beyond it. Task threads retain their separate cap. */
export const COCKPIT_MAX_WORK_ITEMS = 5_000;
export const COCKPIT_MAX_TEAM_CONVERSATIONS = 2_000;
/** What one Task thread and Project Chat keep once the projection must shrink; earlier messages load from the history route. */
const TRIMMED_THREAD_MESSAGES = 20;
const TRIMMED_CHAT_MESSAGES = 20;
/** What one agent keeps of its notes and live stream once the projection must shrink further. */
const TRIMMED_AGENT_ENTRIES = 10;

/** ADR-375: whether the cockpit carries this Task as a summary: it is closed or cancelled, so only history is left to show. */
export function isClosedCockpitWork(state: string): boolean {
  return state === "CLOSED" || state === "CANCELLED";
}

/** The parts of a Task a summary leaves empty; the domain item and its wire form both carry them. */
interface TaskDetails {
  readonly detail?: "summary";
  readonly description: string;
  readonly executionContract: unknown;
  readonly checks: readonly unknown[];
  readonly evidence: readonly unknown[];
  readonly submissions: readonly unknown[];
  readonly resolutionProposal: unknown;
  readonly latestResolution: unknown;
}

/** ADR-375: a Task as the cockpit carries it without its details; the empty parts load when the human opens the Task. */
export function cockpitTaskSummary<T extends TaskDetails>(item: T): T {
  return { ...item, detail: "summary", description: "", executionContract: null, checks: [], evidence: [], submissions: [],
    resolutionProposal: null, latestResolution: null } as T;
}

/** What the cockpit carries of the Work view and the Task threads, with how much it left out. */
export interface LazyCockpitWork {
  readonly items: readonly ProjectJiraItem[];
  readonly conversations: readonly JsonObject[];
  readonly closedTaskCount: number;
  /** Closed Tasks left out to stay within the app's counts, the oldest first. */
  readonly omittedTasks: number;
  /** Task threads left out with them, or to stay within the app's count of threads. */
  readonly omittedConversations: number;
}

/**
 * ADR-375: the Work view's Tasks and the Task threads as the cockpit carries them. Open Tasks and their threads are unchanged. Closed and
 * cancelled Tasks become summaries, and their threads carry no messages but say they have some. Past the app's counts the oldest closed
 * Tasks, by when they closed, are left out with their threads.
 */
export function lazyCockpitWork(input: {
  readonly items: readonly ProjectJiraItem[];
  readonly conversations: readonly JsonObject[];
  /** When each Task entered its current state; a closed Task's is when it closed. */
  readonly stateSince: ReadonlyMap<string, string>;
  readonly includeClosedTasks?: boolean;
  readonly maxItems?: number;
  readonly maxConversations?: number;
}): LazyCockpitWork {
  const maxItems = input.maxItems ?? COCKPIT_MAX_WORK_ITEMS;
  const maxConversations = input.maxConversations ?? COCKPIT_MAX_TEAM_CONVERSATIONS;
  const since = (id: string): string => input.stateSince.get(id) ?? "";
  const closed = input.items.filter(item => isClosedCockpitWork(item.state)).map(({ id }) => id);
  if (input.items.length > maxItems) closed.sort((left, right) => since(right).localeCompare(since(left)) || left.localeCompare(right));
  const kept = new Set(closed.slice(0, Math.max(0, maxItems - (input.items.length - closed.length))));
  const omitted = new Set(closed.filter(id => !kept.has(id)));
  const items = input.includeClosedTasks === false ? input.items.filter(item => !isClosedCockpitWork(item.state)) :
    input.items.flatMap(item => omitted.has(item.id) ? [] : [kept.has(item.id) ? cockpitTaskSummary(item) : item]);
  const workItemId = (conversation: JsonObject): string => typeof conversation["workItemId"] === "string" ? conversation["workItemId"] : "";
  let conversations = input.conversations.flatMap(conversation => {
    const id = workItemId(conversation);
    if (omitted.has(id)) return [];
    if (!kept.has(id)) return [conversation];
    const messages = Array.isArray(conversation["messages"]) ? conversation["messages"] : [];
    const history = conversation["history"] as JsonObject | undefined;
    return [{ ...conversation, messages: [], history: { hasEarlier: messages.length > 0 || history?.["hasEarlier"] === true } }];
  });
  if (conversations.length > maxConversations) {
    // Closed Tasks' threads go first, the oldest first; open Tasks' threads only if the count is still over.
    const order = conversations.map((conversation, index) => ({ index, open: !kept.has(workItemId(conversation)), since: since(workItemId(conversation)) }))
      .sort((left, right) => Number(left.open) - Number(right.open) || left.since.localeCompare(right.since) || left.index - right.index);
    const dropped = new Set(order.slice(0, conversations.length - maxConversations).map(({ index }) => index));
    conversations = conversations.filter((_, index) => !dropped.has(index));
  }
  return { items, conversations, closedTaskCount: closed.length, omittedTasks: omitted.size, omittedConversations: input.conversations.length - conversations.length };
}

/** How the byte budget shrank a projection, as counts only. */
export interface CockpitTrim {
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** Task threads shortened to their newest messages. */
  readonly trimmedThreads: number;
  /** Project Chat messages left for the history route. */
  readonly trimmedChatMessages: number;
  /** Agents whose notes and live stream were shortened. */
  readonly trimmedAgents: number;
  /** Closed Tasks left out of the Work view, the oldest first. */
  readonly omittedTasks: number;
  /** Open Tasks carried as summaries. */
  readonly summarizedTasks: number;
  /** Task threads carried empty. */
  readonly emptiedThreads: number;
}

/** The serialized size of a projection in bytes. */
export function cockpitProjectionBytes(projection: ProjectCockpitProjection): number {
  return Buffer.byteLength(JSON.stringify(projection), "utf8");
}

/**
 * ADR-375: keep a projection within the byte budget so the app always opens the project, shortening messages first and the Task list last.
 * Each step runs only while the projection is still over: each Task thread keeps its newest messages, then Project Chat keeps its newest
 * messages (earlier ones of both load on request), then each agent's notes and live stream keep their newest entries, then the oldest
 * closed Tasks leave the Work view (which then says older Tasks aren't shown), then open Tasks travel as summaries too (their tabs load
 * their details), and last every Task thread travels empty (each loads its newest page when opened). No Task the human can act on is ever
 * left out. A projection already within the budget is returned unchanged.
 */
export function boundCockpitProjection(projection: ProjectCockpitProjection, stateSince: ReadonlyMap<string, string>,
  budget = COCKPIT_PROJECTION_BUDGET_BYTES): { readonly projection: ProjectCockpitProjection; readonly trim?: CockpitTrim } {
  const bytesBefore = cockpitProjectionBytes(projection);
  if (bytesBefore <= budget) return { projection };
  let current = projection;
  let bytes = bytesBefore;
  let trimmedThreads = 0, trimmedChatMessages = 0, trimmedAgents = 0, omittedTasks = 0, summarizedTasks = 0, emptiedThreads = 0;
  const shrink = (next: ProjectCockpitProjection): void => {
    if (next.gitChanges?.length && (next.committed !== current.committed || next.teamConversations !== current.teamConversations)) {
      const visibleMessageIds = new Set(next.committed.flatMap(entry => entry.kind === "message" ? [entry.messageId] : []));
      for (const conversation of next.teamConversations ?? []) {
        for (const message of conversation.messages) visibleMessageIds.add(message.messageId);
      }
      next = { ...next, gitChanges: next.gitChanges.filter(change => visibleMessageIds.has(change.sourceMessageId)) };
    }
    current = next;
    bytes = cockpitProjectionBytes(next);
  };
  const since = (id: string): string => stateSince.get(id) ?? "";
  /** The oldest quarter, at least one, so a far-over projection needs few passes. */
  const oldestQuarter = (items: readonly { readonly id: string }[]): ReadonlySet<string> => new Set([...items]
    .sort((left, right) => since(left.id).localeCompare(since(right.id)) || left.id.localeCompare(right.id))
    .slice(0, Math.max(1, Math.ceil(items.length / 4))).map(({ id }) => id));
  if (bytes > budget && current.teamConversations !== undefined) {
    shrink({ ...current, teamConversations: current.teamConversations.map(conversation => {
      if (conversation.messages.length <= TRIMMED_THREAD_MESSAGES) return conversation;
      trimmedThreads += 1;
      const messages = conversation.messages.slice(-TRIMMED_THREAD_MESSAGES);
      return { ...conversation, messages, history: { hasEarlier: true, before: messages[0]!.messageId } };
    }) });
  }
  const chat = bytes > budget ? newestProjectChat(current.committed, TRIMMED_CHAT_MESSAGES) : undefined;
  if (chat !== undefined) {
    trimmedChatMessages = chat.leftOut;
    shrink({ ...current, committed: chat.entries, committedHistory: { hasEarlier: true, before: chat.before } });
  }
  if (bytes > budget && current.agentActivity !== undefined) {
    const agents = current.agentActivity.agents.map(agent => {
      const narrative = agent.narrative.length > TRIMMED_AGENT_ENTRIES;
      const liveStream = (agent.liveStream?.length ?? 0) > TRIMMED_AGENT_ENTRIES;
      if (!narrative && !liveStream) return agent;
      trimmedAgents += 1;
      return { ...agent, narrative: agent.narrative.slice(-TRIMMED_AGENT_ENTRIES), narrativeTruncated: agent.narrativeTruncated || narrative,
        ...(agent.liveStream === undefined ? {} : { liveStream: agent.liveStream.slice(-TRIMMED_AGENT_ENTRIES),
          liveStreamTruncated: agent.liveStreamTruncated === true || liveStream }) };
    });
    shrink({ ...current, agentActivity: { ...current.agentActivity, agents } });
  }
  while (bytes > budget && current.workHierarchy !== undefined) {
    const closed = current.workHierarchy.items.filter(item => isClosedCockpitWork(item.state));
    if (closed.length === 0) break;
    const leave = oldestQuarter(closed);
    omittedTasks += leave.size;
    shrink({ ...current,
      workHierarchy: { ...current.workHierarchy, truncated: true, items: current.workHierarchy.items.filter(({ id }) => !leave.has(id)) },
      ...(current.teamConversations === undefined ? {} : { teamConversations: current.teamConversations.filter(({ workItemId }) => !leave.has(workItemId)) }) });
  }
  while (bytes > budget && current.workHierarchy !== undefined) {
    const whole = current.workHierarchy.items.filter(({ detail }) => detail === undefined);
    if (whole.length === 0) break;
    const summarize = oldestQuarter(whole);
    summarizedTasks += summarize.size;
    shrink({ ...current, workHierarchy: { ...current.workHierarchy,
      items: current.workHierarchy.items.map(item => summarize.has(item.id) ? cockpitTaskSummary(item) : item) } });
  }
  if (bytes > budget && current.teamConversations !== undefined) {
    shrink({ ...current, teamConversations: current.teamConversations.map(conversation => {
      if (conversation.messages.length === 0) return conversation;
      emptiedThreads += 1;
      return { ...conversation, messages: [], history: { hasEarlier: true } };
    }) });
  }
  return { projection: current, trim: { bytesBefore, bytesAfter: bytes, trimmedThreads, trimmedChatMessages, trimmedAgents, omittedTasks,
    summarizedTasks, emptiedThreads } };
}

/**
 * Project Chat's newest messages with the entries that follow them, cut at a message so its ID is the cursor the history route pages back
 * from; undefined when there are no more messages than that to leave out.
 */
function newestProjectChat(entries: ProjectCockpitProjection["committed"], keep: number):
  { readonly entries: ProjectCockpitProjection["committed"]; readonly before: string; readonly leftOut: number } | undefined {
  const messages = entries.flatMap((entry, index) => entry.kind === "message" ? [{ index, messageId: entry.messageId }] : []);
  if (messages.length <= keep) return undefined;
  const first = messages[messages.length - keep]!;
  return { entries: entries.slice(first.index), before: first.messageId, leftOut: messages.length - keep };
}
