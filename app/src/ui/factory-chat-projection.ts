/** Select workspace chat entries and resolve display attribution. Typed Task updates retain their authored summaries; legacy message forms still use the compatibility prose mappings below. */
import { findTeamAgent, subagentProfileId } from "../core/subagent.js";
import { agentChatInputTarget } from "../core/agent-chat-input.js";
import type { CommittedChatEntry, MessageEntry, TeamConversationProjection } from "../core/chat-activity.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import type { ChannelSelection, WorkspaceAgent } from "./FactoryWorkspaceShared.js";

/** Locate the latest unaddressed human message without a subsequent Manager, Orchestra, error or final entry for the waiting indicator. */
export function latestUnansweredHumanMessageId(
  entries: readonly CommittedChatEntry[],
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): string | undefined {
  const latestHumanIndex = entries.findLastIndex(
    (entry) =>
      entry.kind === "message" &&
      entry.author.kind === "human" && entry.addressedAgentIds === undefined,
  );
  if (latestHumanIndex < 0) return undefined;

  const latestHuman = entries[latestHumanIndex];
  if (latestHuman?.kind !== "message" || latestHuman.agentInput?.state === "cancelled" || latestHuman.agentInput?.state === "failed") return undefined;
  const managerReplied = entries
    .slice(latestHumanIndex + 1)
    .some(
      (entry) => {
        if (entry.kind === "error" || entry.kind === "final") return true;
        if (entry.kind !== "message" || entry.author.kind !== "agent") {
          return false;
        }
        const author = workspaceAgentForMessage(entry, manager, consultants);
        return (
          author?.id === manager?.id ||
          (author === undefined &&
            entry.author.displayName.toLowerCase() === "orchestra")
        );
      },
    );
  return managerReplied ? undefined : latestHuman.eventId;
}

/** Group adjacent agent messages only when channel and execution attribution match. */
export function isConversationContinuation(
  previous: CommittedChatEntry | undefined,
  current: CommittedChatEntry,
): boolean {
  if (
    previous?.kind !== "message" ||
    current.kind !== "message" ||
    previous.channelId !== current.channelId ||
    previous.author.kind !== "agent" ||
    current.author.kind !== "agent"
  ) {
    return false;
  }
  const before = previous.author.attribution;
  const after = current.author.attribution;
  return (
    before.logicalAgentId === after.logicalAgentId &&
    before.logicalRole === after.logicalRole &&
    before.attemptNumber === after.attemptNumber &&
    before.executor === after.executor &&
    before.executionLocation === after.executionLocation
  );
}

/** Select the existing projection entries for project, Manager, consultant or exact work-item conversation views. */
export function entriesForWorkspaceChannel(
  channel: ChannelSelection,
  projection: ProjectCockpitProjection,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
  includeAllTeamActivity = false,
): readonly CommittedChatEntry[] {
  if (channel.kind === "command" || channel.kind === "team") {
    if (includeAllTeamActivity) {
      return mergeEntries(projection.committed, projectedTeamEntries(projection, undefined, consultants));
    }
    const cards = outcomeCardSourceIds(projection);
    return mergeEntries(projectConversationEntries(projection), projectNarrativeEntries(projection, manager, consultants))
      .filter((entry) => isOutcomeConversationEntry(entry, manager, consultants) || ownsOutcomeCard(entry, cards));
  }
  if (channel.kind === "workItemThread") {
    return projection.teamConversations?.find(
      ({ threadRoute }) => threadRoute === channel.route,
    )?.messages ?? [];
  }
  if (channel.kind === "chatroom") return [];
  if (channel.kind === "agent" && channel.agentId === manager?.id) {
    // M1's live chat is the committed user/Project Lead conversation. Project Chat
    // remains the broader narrative that also carries selected consultant updates.
    const cards = outcomeCardSourceIds(projection);
    return projectConversationEntries(projection)
      .filter((entry) => isOutcomeConversationEntry(entry, manager, consultants) || ownsOutcomeCard(entry, cards));
  }
  const consultant =
    channel.kind === "pair"
      ? findTeamAgent(consultants, channel.consultantId)
      : findTeamAgent(consultants, channel.agentId);
  if (consultant === undefined) return [];
  return mergeEntries(
    projectConversationEntries(projection).filter(
      (entry) =>
        entry.addressedAgentIds?.some((agentId) => subagentProfileId(agentId) === consultant.id) === true || workspaceAgentForMessage(entry, manager, consultants)?.id ===
        consultant.id,
    ),
    projectedTeamEntries(projection, consultant, consultants).filter(
      (entry) => {
        const author = workspaceAgentForMessage(entry, manager, consultants);
        return author?.id === manager?.id || author?.id === consultant.id;
      },
    ),
  );
}

/**
 * ADR-282: the default conversation is between the human and the Agent, in outcomes.
 * Subagent reports to the Agent and the Agent's replies to subagents stay in the
 * dashboard and the full team-activity view; anything addressed to the human stays here.
 */
export function isOutcomeConversationEntry(
  entry: CommittedChatEntry,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): boolean {
  if (entry.kind !== "message" || entry.author.kind !== "agent") return true;
  if (entry.taskUpdate !== undefined) return entry.taskUpdate.audience === "human";
  const authorId = entry.author.attribution.logicalAgentId;
  const author = workspaceAgentForMessage(entry, manager, consultants);
  const fromAgent = manager !== undefined && (authorId === manager.id || author?.id === manager.id);
  if (fromAgent) {
    return entry.humanCommandReceipt !== undefined ||
      !(entry.addressedAgentIds ?? []).some((agentId) => agentId !== manager.id);
  }
  const fromSubagent = authorId?.includes(".sub-") === true || author !== undefined;
  return !fromSubagent;
}

/**
 * ADR-296: a report the outcome conversation hides can still own the result the human
 * cares about, its changed files and delivered output. The conversation keeps such a
 * report only as the anchor for those cards, so they stay where the work finished.
 * Returns the messages kept for their cards alone; other views show them in full.
 */
export function outcomeCardOnlyMessageIds(
  channel: ChannelSelection,
  entries: readonly CommittedChatEntry[],
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
  includeAllTeamActivity = false,
): ReadonlySet<string> {
  const outcomeView = ((channel.kind === "command" || channel.kind === "team") && !includeAllTeamActivity) ||
    (channel.kind === "agent" && channel.agentId === manager?.id);
  if (!outcomeView) return new Set();
  return new Set(entries.flatMap((entry) =>
    entry.kind === "message" && !isOutcomeConversationEntry(entry, manager, consultants) ? [entry.messageId] : []));
}

/** A workspace channel's entries and the ones among them kept only for their outcome cards (ADR-296). */
export function workspaceChannelView(
  channel: ChannelSelection,
  projection: ProjectCockpitProjection,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
  includeAllTeamActivity = false,
): { readonly entries: readonly CommittedChatEntry[]; readonly cardOnlyMessageIds: ReadonlySet<string> } {
  const entries = entriesForWorkspaceChannel(channel, projection, manager, consultants, includeAllTeamActivity);
  return { entries, cardOnlyMessageIds: outcomeCardOnlyMessageIds(channel, entries, manager, consultants, includeAllTeamActivity) };
}

/** The messages that own a changes or delivered-files card in this projection (the chat shows the single legacy summary only without per-Task outputs). */
function outcomeCardSourceIds(projection: ProjectCockpitProjection): ReadonlySet<string> {
  const deliveries = projection.taskOutputSummaries ?? (projection.deliverySummary === undefined ? [] : [projection.deliverySummary]);
  return new Set([
    ...(projection.gitChanges ?? []).map((change) => change.sourceMessageId),
    ...deliveries.flatMap((delivery) => delivery.sourceMessageId === undefined ? [] : [delivery.sourceMessageId]),
  ]);
}

/** True for a message that owns a changes or delivered-files card. */
function ownsOutcomeCard(entry: CommittedChatEntry, cards: ReadonlySet<string>): boolean {
  return entry.kind === "message" && cards.has(entry.messageId);
}

/** Filter project messages and apply the existing legacy bootstrap and completion-text presentation rules. */
function projectConversationEntries(
  projection: ProjectCockpitProjection,
): readonly MessageEntry[] {
  return projection.committed
    .filter(
      (entry): entry is MessageEntry =>
        entry.kind === "message" &&
        !isLegacyBootstrapMessage(entry.body),
    )
    .map((entry) => ({
      ...entry,
      body: conversationalProjectBody(entry.body),
    }));
}

/** Recognize the two exact obsolete bootstrap messages hidden from the current conversation view. */
function isLegacyBootstrapMessage(body: string): boolean {
  return (
    body ===
      "Welcome to Orchestra. Open Agents to designate your Project Lead, then tell the team what you want to accomplish." ||
    body ===
      "The plan is ready. Approve it to let the team implement, test, and review."
  );
}

/** Translate recognized legacy project narration while preserving other message bodies unchanged. */
export function conversationalProjectBody(body: string): string {
  if (
    body.startsWith(
      "Done — the team completed and independently reviewed your request.",
    )
  ) {
    return body.replace(
      /\s+(?:Output files:|No output file was published\.).*$/su,
      "",
    );
  }
  if (body.startsWith("Delivery verified for the accepted Plan ")) {
    return (
      "Done — the team completed and independently reviewed your request. " +
      "You can open the finished result in Output."
    );
  }
  if (body.startsWith("Orchestra could not complete this request.")) {
    return (
      "I couldn’t complete that attempt. Your message is safe, and the " +
      "diagnostics contain the details if you want to inspect them."
    );
  }
  return body;
}

/**
 * Index every conversation by the message event ids it carries.
 *
 * Callers previously scanned `teamConversations` per rendered entry, which is quadratic in
 * transcript length and re-ran on every keystroke because the composer draft is a
 * controlled prop (NFR-PERF-001).
 */
export function conversationsByEventId(
  projection: ProjectCockpitProjection,
): ReadonlyMap<string, TeamConversationProjection> {
  const index = new Map<string, TeamConversationProjection>();
  for (const conversation of projection.teamConversations ?? []) {
    for (const message of conversation.messages) {
      if (!index.has(message.eventId)) index.set(message.eventId, conversation);
    }
  }
  return index;
}

/** Include typed Task reports and selected legacy team narration, preserving typed summaries without prose translation. */
function projectNarrativeEntries(
  projection: ProjectCockpitProjection,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): readonly MessageEntry[] {
  const submissionChannels = new Set<string>();
  const conversationOf = conversationsByEventId(projection);
  return projectedTeamEntries(projection, undefined, consultants)
    .filter((entry) => {
      if (entry.taskUpdate !== undefined) return true;
      if (entry.body.startsWith("Candidate result submitted: ")) {
        if (submissionChannels.has(entry.channelId)) return false;
        submissionChannels.add(entry.channelId);
      }
      if (
        /^(?:Progress|Candidate result submitted|Blocked|Question for (?:Project Lead|Agent)): /u.test(
          entry.body,
        )
      ) {
        return true;
      }
      const logicalAgentId =
        entry.author.kind === "agent"
          ? entry.author.attribution.logicalAgentId
          : undefined;
      const managerAuthored =
        logicalAgentId === "agent:project-lead" ||
        logicalAgentId === manager?.id;
      return managerAuthored && entry.body.startsWith("Project Lead assigned ");
    })
    .map((entry) => {
      // Typed reports retain the exact author summary, without legacy prose inference.
      if (entry.taskUpdate !== undefined) return entry;
      const conversation = conversationOf.get(entry.eventId);
      const assignedConsultant = projectNarrativeConsultant(
        conversation?.participantIds ?? [],
        manager,
        consultants,
      );
      return {
        ...entry,
        body: projectNarrativeBody(
          entry.body,
          assignedConsultant,
          manager,
          conversation?.workItemId,
        ),
      };
    });
}

/** Translate legacy submission and assignment prose using historical delivery slots and phrase matching; typed Task updates bypass this path. */
export function projectNarrativeBody(
  body: string,
  consultant: WorkspaceAgent | undefined,
  manager: WorkspaceAgent | undefined,
  workItemId: string | undefined,
): string {
  const slot = deliverySlot(workItemId) ?? deliverySlot(body);
  if (body.startsWith("Candidate result submitted: ")) {
    const summary = body.slice("Candidate result submitted: ".length);
    const reviewPassed =
      /^APPROVE\b|independent review (?:passed|approved)|reviewed predecessor .*\b(?:passed|approved)\b/iu.test(
        summary,
      );
    const checksPassed =
      /acceptance (?:check|verified).*\bpass(?:ed)?\b|\bchecks? (?:passed|pass)\b|\bpass(?:ed)?\b.*\bchecks?\b/iu.test(
        summary,
      );
    if (slot === "review") {
      return reviewPassed
        ? "The independent review passed. The result is ready to deliver."
        : `Independent-review update: ${summary}`;
    }
    if (slot === "test") {
      return checksPassed
        ? "I ran the acceptance checks. They passed."
        : `Acceptance-check update: ${summary}`;
    }
    if (slot === "implementation") {
      return `I finished the implementation and sent it to ${
        manager?.name ?? "the Agent"
      }.`;
    }
    if (
      /^(?:APPROVE|REJECT)\b|independent review|reviewed predecessor/iu.test(
        summary,
      )
    ) {
      return reviewPassed
        ? "The independent review passed. The result is ready to deliver."
        : `Independent-review update: ${summary}`;
    }
    if (
      /acceptance (?:check|verified)|\bchecks? (?:passed|pass|failed|fail)\b/iu.test(
        summary,
      )
    ) {
      return checksPassed
        ? "I ran the acceptance checks. They passed."
        : `Acceptance-check update: ${summary}`;
    }
    if (/\bimplemented\b|\bcandidate complete\b|\bchanged:/iu.test(summary)) {
      return `I finished the implementation and sent it to ${
        manager?.name ?? "the Agent"
      }.`;
    }
    return `I finished this task and sent the result to ${
      manager?.name ?? "the Agent"
    }.`;
  }
  if (!body.startsWith("Project Lead assigned ")) return body;

  const name = consultant?.name ?? "the subagent";
  const taskTitle = body.match(/(?:^|\n)Task: ([^\n]+)(?:\n|$)/u)?.[1]?.trim();
  const titledTask = taskTitle !== undefined && taskTitle.length > 0;
  if (slot === "implementation") {
    return titledTask
      ? `I’ve assigned "${taskTitle}" to ${name}.`
      : `I’ve asked ${name} to build this. The requirements and acceptance checks are in the task.`;
  }
  if (slot === "test") {
    return titledTask
      ? `${name} finished the implementation. I’ve assigned "${taskTitle}" for acceptance checks.`
      : `${name} finished the implementation. I’ve asked them to run the acceptance checks.`;
  }
  if (slot === "review") {
    return titledTask
      ? `The acceptance checks passed. I’m reviewing "${taskTitle}" before delivery.`
      : "The acceptance checks passed. I’m reviewing the result before delivery.";
  }
  return titledTask
    ? `I’ve assigned "${taskTitle}" to ${name}.`
    : `I’ve assigned the next task to ${name}.`;
}

type DeliverySlot = "implementation" | "test" | "review";

const GENERIC_CONSULTANT_AGENT_IDS = new Set([
  "agent:developer",
  "agent:quality",
  "agent:independent-reviewer",
  "agent:ux",
  "agent:researcher",
  "agent:evidence-verifier",
]);

/** Recognize historical implementation, test and review markers used only by legacy narrative formatting. */
function deliverySlot(value: string | undefined): DeliverySlot | undefined {
  if (value?.includes(":implementation") === true) return "implementation";
  if (value?.includes(":test") === true) return "test";
  if (value?.includes(":review") === true) return "review";
  return undefined;
}

/** Resolve the first non-Manager participant that the current roster can display for a legacy conversation. */
export function projectNarrativeConsultant(
  participantIds: readonly string[],
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): WorkspaceAgent | undefined {
  return participantIds
    .filter((participantId) => participantId !== manager?.id)
    .map((participantId) =>
      consultantForLogicalAgentId(participantId, consultants),
    )
    .find((candidate) => candidate !== undefined);
}

/** Collect matching team messages once by event identity, then order them by recorded instant and event ID. */
function projectedTeamEntries(
  projection: ProjectCockpitProjection,
  consultant: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): readonly MessageEntry[] {
  const byId = new Map<string, MessageEntry>();
  for (const conversation of projection.teamConversations ?? []) {
    if (
      consultant !== undefined &&
      !conversation.participantIds.some(
        (participantId) =>
          consultantForLogicalAgentId(participantId, consultants)?.id ===
          consultant.id,
      )
    ) {
      continue;
    }
    for (const message of conversation.messages) {
      byId.set(message.eventId, message);
    }
  }
  return [...byId.values()].sort(
    (left, right) =>
      left.committedAt.localeCompare(right.committedAt) ||
      left.eventId.localeCompare(right.eventId),
  );
}

/** Combine entries by event identity, retaining committed typed metadata on team collisions. */
function mergeEntries(
  primary: readonly CommittedChatEntry[],
  team: readonly MessageEntry[],
): readonly CommittedChatEntry[] {
  const byId = new Map<string, CommittedChatEntry>();
  for (const entry of primary) byId.set(entry.eventId, entry);
  for (const entry of team) {
    const committed = byId.get(entry.eventId);
    byId.set(entry.eventId, committed?.kind === "message" && committed.taskUpdate !== undefined
      ? { ...entry, taskUpdate: { ...entry.taskUpdate, ...committed.taskUpdate } }
      : entry);
  }
  return [...byId.values()].sort(
    (left, right) =>
      left.committedAt.localeCompare(right.committedAt) ||
      left.eventId.localeCompare(right.eventId),
  );
}

/** Prefer exact agent identity for attribution, then apply existing display-name and legacy role fallbacks; this lookup grants no execution authority. */
export function workspaceAgentForMessage(
  entry: MessageEntry,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
): WorkspaceAgent | undefined {
  if (entry.author.kind === "human") return undefined;
  const authorAgentId = entry.author.attribution.logicalAgentId;
  const exact = [manager, ...consultants].find((candidate) => candidate !== undefined && candidate.id === authorAgentId);
  if (exact !== undefined) return exact;
  const direct = [manager, ...consultants].find(
    (candidate) =>
      candidate?.name.toLowerCase() === entry.author.displayName.toLowerCase(),
  );
  if (direct !== undefined) return direct;
  if (entry.author.kind !== "agent") return undefined;
  const logicalAgentId = entry.author.attribution.logicalAgentId;
  const role = entry.author.attribution.logicalRole.toLowerCase();
  if (
    logicalAgentId === "agent:project-lead" ||
    role.includes("project-lead") ||
    role.includes("project lead")
  ) {
    return manager;
  }
  if (
    logicalAgentId?.startsWith("agent:orchestra") === true ||
    role.includes("orchestra guide")
  ) {
    return undefined;
  }
  return consultantForLogicalAgentId(
    logicalAgentId ?? `agent:${role.replaceAll(" ", "-")}`,
    consultants,
  );
}

/** Resolve display attribution by exact identity, a sole consultant or one unambiguous legacy role-keyword match. */
function consultantForLogicalAgentId(
  logicalAgentId: string,
  consultants: readonly WorkspaceAgent[],
): WorkspaceAgent | undefined {
  if (logicalAgentId === "agent:project-lead") return undefined;
  const exact = findTeamAgent(consultants, logicalAgentId);
  if (exact !== undefined) return exact;
  if (consultants.length === 1) return consultants[0];
  if (!GENERIC_CONSULTANT_AGENT_IDS.has(logicalAgentId)) return undefined;
  const keywords =
    logicalAgentId === "agent:developer"
      ? ["software", "engineer", "developer"]
      : logicalAgentId === "agent:quality"
        ? ["quality", "test", "qa"]
        : logicalAgentId === "agent:independent-reviewer"
          ? ["review", "auditor"]
          : logicalAgentId === "agent:ux"
            ? ["ux", "design"]
            : logicalAgentId === "agent:researcher"
              ? ["research"]
              : logicalAgentId === "agent:evidence-verifier"
                ? ["evidence", "verification", "verify"]
                : logicalAgentId
                    .replace(/^agent:/, "")
                    .split("-")
                    .filter((value) => value.length > 2);
  const matches = consultants.filter(({ role }) => {
    const normalized = role.toLowerCase();
    return keywords.some((keyword) => normalized.includes(keyword));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolve the selected roster agent and whether the current channel permits the ordinary Manager composer. */
export function workspaceChatTarget(
  activeChannel: ChannelSelection,
  manager: WorkspaceAgent | undefined,
  consultants: readonly WorkspaceAgent[],
) {
  const selectedAgent =
    activeChannel.kind === "agent"
      ? manager?.id === activeChannel.agentId
        ? manager
        : findTeamAgent(consultants, activeChannel.agentId)
      : activeChannel.kind === "pair"
        ? findTeamAgent(consultants, activeChannel.consultantId)
      : manager;
  const usesProjectRoom =
    manager !== undefined &&
    (activeChannel.kind === "team" ||
      activeChannel.kind === "command" ||
      ((activeChannel.kind === "agent" || activeChannel.kind === "pair") && selectedAgent !== undefined));
  const canSend = usesProjectRoom && selectedAgent?.id === manager?.id;
  return { selectedAgent, canSend, usesProjectRoom };
}

/** ADR-341: the Agent's running turn, which a message in the main chat steers. */
export function managerSteerTarget(projection: Pick<ProjectCockpitProjection, "agentActivity">, managerId: string | undefined) {
  const activity = projection.agentActivity?.agents.find((entry) => entry.responsibility === "manager" && entry.agent.id === managerId);
  return agentChatInputTarget(managerId, activity?.control);
}
