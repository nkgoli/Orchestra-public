/** Validates explicitly authored chatroom rounds and projects their current contributions and attention readiness. Observing expiry or participation does not advance Task lifecycle. */
import { decideDelivery, teamAgentName, parseChatroomContract, validChatroomParticipants, type AgentDeliberationContract, type CommittedDomainEvent,
  type MemoryRecordVersion, type ProjectJiraProjection, type ProjectTeam } from "../domain/index.js";
import type { ManagerFeatureAssignment } from "../ports/index.js";
import type { ManagerAttentionState } from "./manager-attention-service.js";

type ChatroomRoundState = "active" | "awaitingAcceptance" | "needsDecision" | "ended" | "completed";

/** Counts retrievable participant contributions and exact peer replies to evaluate eligibility under the authored round contract. */
export function chatroomProgress(contract: AgentDeliberationContract, records: readonly MemoryRecordVersion[], now: string) {
  const delivered = records.filter((record) => record.deliberation?.sessionId === contract.sessionId &&
    record.writtenBy !== undefined && contract.participantAgentIds.includes(record.writtenBy) &&
    record.content !== undefined && record.trust !== "quarantined" && decideDelivery(record).deliver);
  return {
    expired: contract.chatroom !== undefined && Date.parse(now) >= Date.parse(contract.chatroom.deadline),
    participants: contract.participantAgentIds.map((agentId) => {
      const own = delivered.filter((record) => record.writtenBy === agentId);
      const opening = own.some((record) => record.deliberation?.sequence === 1);
      const peerReply = own.some((record) => {
        const reply = record.deliberation?.inReplyTo;
        return record.deliberation!.sequence > 1 && reply !== undefined &&
          delivered.some((peer) => peer.recordId === reply.recordId && peer.version === reply.version &&
            peer.writtenBy !== agentId);
      });
      const synthesis = own.some((record) => record.deliberation?.kind === "synthesis");
      return { agentId, opening, peerReply, contributionCount: own.length,
        contributionLimit: contract.maxContributionsPerParticipant,
        completionEligible: opening && (contract.chatroom?.requirePeerReply !== true || peerReply) &&
          (contract.chatroom?.summarizerAgentId !== agentId || synthesis) };
    }),
  };
}

/** New authority only. Exact journal replays bypass this time-sensitive admission. ADR-327: the deadline horizon (one hour by default) is the human's. */
export function validateNewChatroomRounds(features: readonly ManagerFeatureAssignment[],
  prior: readonly AgentDeliberationContract[], now: string, deadlineHorizonMs = 3_600_000): void {
  const sessions = new Set<string>();
  const rooms = new Set<string>();
  for (const feature of features) {
    const contract = feature.deliberation;
    if (!contract?.chatroom || sessions.has(contract.sessionId)) continue;
    sessions.add(contract.sessionId);
    const room = contract.chatroom;
    try { parseChatroomContract(room); } catch { throw new Error("CHATROOM_ROUND_AUTHORITY_INVALID"); }
    const group = features.filter((item) => item.deliberation?.sessionId === contract.sessionId);
    const previous = prior.filter((item) => item.chatroom?.roomId === room.roomId);
    if (!Number.isFinite(Date.parse(now)) || contract.technicalCollaboration === true ||
      contract.participantAgentIds.length < (room.mode === "research" ? 1 : 2) ||
      !validChatroomParticipants(room, contract.participantAgentIds) || contract.maxContributionsPerParticipant < (room.requirePeerReply ? 2 : 1) ||
      rooms.has(room.roomId) || prior.some((item) => item.sessionId === contract.sessionId) ||
      room.round !== Math.max(0, ...previous.map((item) => item.chatroom!.round)) + 1 ||
      Date.parse(room.deadline) <= Date.parse(now) ||
      Date.parse(room.deadline) > Date.parse(now) + deadlineHorizonMs ||
      group.length !== contract.participantAgentIds.length ||
      new Set(group.map((item) => item.agentId)).size !== group.length ||
      group.some((item) => !contract.participantAgentIds.includes(item.agentId) ||
        JSON.stringify(item.deliberation) !== JSON.stringify(contract) ||
        item.action !== "work" || item.artifactPolicy !== "evidenceOnly" || (item.dependsOn?.length ?? 0) > 0)) {
      throw new Error("CHATROOM_ROUND_AUTHORITY_INVALID");
    }
    rooms.add(room.roomId);
  }
}

/** UI-167: rebuild from authorized canonical heads and Jira; no second ledger. */
export function projectChatrooms(events: readonly CommittedDomainEvent[], input: {
  readonly projectId: string; readonly jira: ProjectJiraProjection; readonly team: ProjectTeam; readonly now: string;
}) {
  const tasks = input.jira.items.filter((item) => item.level === "task" && item.executionContract?.deliberation?.chatroom);
  if (tasks.length === 0) return [];
  const contracts = new Map(tasks.map((item) => {
    const contract = item.executionContract!.deliberation!;
    return [contract.sessionId, contract] as const;
  }));
  const heads = new Map<string, MemoryRecordVersion>();
  for (const event of events) {
    if (event.schema !== "orchestra.memory.snapshot.v1" || event.projectFeed?.projectId !== input.projectId) continue;

    const memory = (event.payload as unknown as { snapshot?: MemoryRecordVersion }).snapshot;
    if (!memory || memory.projectId !== input.projectId) continue;
    if ((heads.get(memory.recordId)?.version ?? 0) < memory.version) heads.set(memory.recordId, memory);
  }
  // ADR-273: room participants are spawned subagents; label them by profile.
  const names = { get: (agentId: string) => teamAgentName(input.team, agentId) };
  const groups = new Map<string, AgentDeliberationContract[]>();
  for (const contract of contracts.values()) {
    const roomId = contract.chatroom!.roomId;
    groups.set(roomId, [...groups.get(roomId) ?? [], contract]);
  }
  let bytes = 0;
  return [...groups.entries()].sort((a, b) =>
    Math.max(...b[1].map((item) => Date.parse(item.chatroom!.deadline))) -
      Math.max(...a[1].map((item) => Date.parse(item.chatroom!.deadline))) || a[0].localeCompare(b[0]))
    .slice(0, 4).map(([roomId, allRounds]) => {
      const rounds = allRounds.sort((a, b) => b.chatroom!.round - a.chatroom!.round).slice(0, 4);
      const mode = rounds[0]!.chatroom!.mode ?? "discuss";
      return {
        roomId, topic: rounds[0]!.topic,
        mode, modeLabel: chatroomModeLabel(mode),
        historyNotice: (allRounds.length > rounds.length ? "Showing the latest four rounds." : "All room rounds shown.") +
          (groups.size > 4 ? " Showing the four most recent rooms; older room IDs remain available through Jira." : ""),
        followUpCommand: rounds[0]!.chatroom!.mode === "research"
          ? "/research " + roomId + " " : "Continue team room " + roomId + ": ",
        rounds: rounds.map((contract) => {
          const roundTasks = tasks.filter((task) => task.executionContract?.deliberation?.sessionId === contract.sessionId);
          const humanDirected = roundTasks.length > 0 && roundTasks.every((task) => task.executionContract?.humanDirection !== undefined);
          const records = [...heads.values()]
            .filter((record) =>
              record.content !== undefined && record.trust !== "quarantined" && decideDelivery(record).deliver &&
              record.deliberation?.sessionId === contract.sessionId &&
              record.writtenBy !== undefined && contract.participantAgentIds.includes(record.writtenBy) &&
              record.deliberation.sequence >= 1 && record.deliberation.sequence <= contract.maxContributionsPerParticipant &&
              roundTasks.some((task) => task.assignedTo?.id === record.writtenBy && record.provenance.derivedFrom.includes(task.id)))
            .sort((a, b) => a.deliberation!.sequence - b.deliberation!.sequence ||
              a.writtenBy!.localeCompare(b.writtenBy!));
          const progress = chatroomProgress(contract, records, input.now);
          const accepted = contract.participantAgentIds.every((id) => roundTasks.some((task) =>
            task.assignedTo?.id === id && ["RESOLVED", "CLOSED"].includes(task.state) &&
            task.latestResolution?.code === "COMPLETED"));
          const ended = contract.participantAgentIds.every((id) => roundTasks.some((task) =>
            task.assignedTo?.id === id && ["RESOLVED", "CLOSED", "CANCELLED"].includes(task.state)));
          const needsDecision = roundTasks.some((task) =>
            ["NEEDS_INPUT", "BLOCKED", "ESCALATED"].includes(task.attention));
          const completionEligible = progress.participants.every((item) => item.completionEligible);
          // UI-167/168: presentation follows the same existing precedence as the
          // status label. Expiry needs a Lead decision; it is not Task completion.
          const state: ChatroomRoundState = accepted ? "completed" : ended ? "ended" :
            progress.expired ? "needsDecision" : needsDecision ? "needsDecision" :
              completionEligible ? "awaitingAcceptance" : "active";
          const contributions = records.flatMap((record) => {
            const size = Buffer.byteLength(record.content!, "utf8") +
              Buffer.byteLength(JSON.stringify(record.deliberation!.sources ?? []), "utf8") +
              Buffer.byteLength(JSON.stringify(record.deliberation!.citedContributions ?? []), "utf8");
            if (bytes + size > 65_536) return [];
            bytes += size;
            const reply = record.deliberation!.inReplyTo;
            const report = record.report;
            return [{
              recordId: record.recordId, version: record.version, agentId: record.writtenBy!,
              authorLabel: names.get(record.writtenBy!) ?? record.writtenBy!,
              kind: record.deliberation!.kind, content: report === undefined ? record.content! : `${report.title}\n\nSaved report: ${report.path}\n\nOpen Project storage / Reports to read the Markdown.`,
              sequence: record.deliberation!.sequence,
              ...(record.deliberation!.sources === undefined ? {} : { sources: record.deliberation!.sources }),
              ...(record.deliberation!.citedContributions === undefined ? {} : { citedContributions: record.deliberation!.citedContributions }),
              ...(reply === undefined ? {} : { inReplyTo: reply }),
            }];
          });
          const summary = contributions.find((entry) => entry.agentId === contract.chatroom!.summarizerAgentId &&
            entry.kind === "synthesis");
          const mode = contract.chatroom!.mode ?? "discuss";
          return {
            sessionId: contract.sessionId, round: contract.chatroom!.round, topic: contract.topic,
            mode, modeLabel: chatroomModeLabel(mode), maxContributionsPerParticipant: contract.maxContributionsPerParticipant,
            deadline: contract.chatroom!.deadline, state,
            statusLabel: humanDirected ? (
              accepted ? "Tasks completed · participant results in Project Chat" :
              ended ? "Round ended · incomplete participation" :
              progress.expired ? "Time bound reached · incomplete round awaiting your decision" :
              needsDecision ? "Participant needs your decision" :
              completionEligible ? "Peer replies recorded · awaiting checked submissions" : chatroomModeLabel(mode) + " in progress"
            ) : accepted ? (summary ? "Tasks accepted · participant synthesis recorded" : "Tasks accepted · see manager summary in chat") :
              ended ? "Round ended · incomplete participation" :
              progress.expired ? "Time bound reached · incomplete round awaiting manager decision" :
              needsDecision ? "Participant needs a manager decision" :
              completionEligible
                ? (summary ? "Participant synthesis recorded · awaiting manager acceptance" : "Peer replies recorded · awaiting manager acceptance")
                : chatroomModeLabel(mode) + " in progress",
            participants: progress.participants.map((participant) => ({
              ...participant, label: names.get(participant.agentId) ?? participant.agentId,
              ...(contract.chatroom!.participantBriefs?.find((item) => item.agentId === participant.agentId) === undefined ? {} : {
                brief: contract.chatroom!.participantBriefs!.find((item) => item.agentId === participant.agentId)!.brief,
              }),
            })),
            contributions,
            ...(summary === undefined ? {} : { summary: {
              recordId: summary.recordId, version: summary.version, authorLabel: summary.authorLabel, content: summary.content,
              ...(summary.sources === undefined ? {} : { sources: summary.sources }),
              ...(summary.citedContributions === undefined ? {} : { citedContributions: summary.citedContributions }),
            } }),
            transcriptNotice: contributions.length < records.length
              ? "Transcript truncated; full cited records remain in project memory." : "Public discussion · untrusted agent contributions",
          };
        }).reverse(),
      };
    });
}

/** Maps the closed chatroom mode to fixed presentation wording. */
function chatroomModeLabel(mode: "debate" | "discuss" | "research"): string {
  return mode === "debate" ? "Debate" : mode === "research" ? "Research" : "Discussion";
}

/** PM-133: attention batching observes exact authored Tasks; it never advances them. */
export function chatroomSubmissionAttention(jira: ProjectJiraProjection, source: ManagerAttentionState,
  observed: readonly ManagerAttentionState[], now: string) {
  if (source.consultantUpdate?.kind !== "submission") return undefined;
  const task = jira.items.find((item) => item.id === source.consultantUpdate!.workItemId && item.level === "task");
  const contract = task?.executionContract?.deliberation;
  if (!contract?.chatroom) return undefined;
  const group = jira.items.filter((item) => item.level === "task" &&
    item.executionContract?.deliberation?.sessionId === contract.sessionId &&
    JSON.stringify(item.executionContract.deliberation) === JSON.stringify(contract));
  const taskIds = group.map((item) => item.id);
  const ready = !jira.truncated && contract.participantAgentIds.every((agentId) => group.some((item) =>
    item.assignedTo?.id === agentId && (["RESOLVED", "CLOSED", "CANCELLED"].includes(item.state) ||
      (item.state === "VERIFYING" && observed.some((attention) => attention.consultantUpdate?.kind === "submission" &&
        attention.consultantUpdate.authorId === agentId && attention.consultantUpdate.workItemId === item.id)))));
  const terminal = group.some((item) => item.state === "CANCELLED" ||
    ["NEEDS_INPUT", "BLOCKED", "ESCALATED"].includes(item.attention));
  return { sessionId: contract.sessionId, deadline: contract.chatroom.deadline, taskIds,
    ready: ready || terminal || Date.parse(now) >= Date.parse(contract.chatroom.deadline),
    sourceIds: observed.filter((item) => item.status === "pending" && item.consultantUpdate?.kind === "submission" &&
      group.some((task) => task.id === item.consultantUpdate!.workItemId &&
        task.assignedTo?.id === item.consultantUpdate!.authorId)).map((item) => item.sourceId),
  };
}
