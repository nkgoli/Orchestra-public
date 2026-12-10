/** Executes explicit human command semantics through ordinary consultation and Jira services. Durable source identities preserve human provenance and prevent new work from being invented during replay. */
import {
  createConsultationSpecification,
  isSubagentId,
  spawnSubagentId,
  type ChannelMessage,
  type HumanChatCommand,
  type HumanTaskDirection,
  type TaskGitContract,
} from "../domain/index.js";
import type { ManagerTurnDecision, ProjectInputAttachmentReference } from "../ports/index.js";
import type { ConsultationAuthority, ConsultationService } from "./consultation-service.js";
import type { ManagerJiraCommandService, ManagerJiraPlanResult } from "./manager-jira-command-service.js";
import type { ManagerConsultationActivation } from "./manager-consultation-command-service.js";
import type { WorkItemCommandAuthority } from "./work-item-service.js";

type WorkDecision = Extract<ManagerTurnDecision, { kind: "projectWork" }>;

/** PM-134: interprets explicit command semantics, without invoking a planning model. */
export class HumanChatCommandService {
  /** Retains canonical command services and deterministic identity generation; no planning model is invoked here. */
  constructor(private readonly dependencies: {
    readonly jira: ManagerJiraCommandService;
    readonly consultations: Pick<ConsultationService, "create">;
    readonly uuid: (scope: string) => string;
    readonly digest: (scope: string) => string;
  }) {}

  /** Checks human authorship, creates an addressed consultation for questions, or persists the exact direct work assignment with replay-safe source binding. */
  async dispatch(input: {
    readonly message: ChannelMessage;
    readonly managerId: string;
    readonly projectRevision: number;
    readonly authority: WorkItemCommandAuthority;
    readonly attachments: ReadonlyMap<string, ProjectInputAttachmentReference>;
    readonly repository?: { readonly repositoryId: string; readonly repositoryGeneration: number; readonly headCommit: string };
  }): Promise<{ readonly work?: ManagerJiraPlanResult; readonly consultations: readonly ManagerConsultationActivation[] }> {
    const command = input.message.humanCommand;
    if (input.message.authorKind !== "human" || input.authority.actor.kind !== "user" ||
      input.message.authorId !== input.authority.actor.id || command === undefined) throw new Error("HUMAN_COMMAND_AUTHORITY_INVALID");
    const humanDirection: HumanTaskDirection = { actorId: input.message.authorId, sourceMessageId: input.message.messageId,
      commandKind: command.kind, completion: "onValidatedSubmission" };
    if (command.kind === "question" || command.kind === "followup") {
      const consultationId = `consultation:${this.dependencies.uuid(`human-question:${input.authority.projectId}:${input.message.messageId}`)}`;
      // ADR-273: a new question spawns its own subagent; a follow-up or Task-bound question
      // keeps the address the human selected, which the runtime matched to the Task's owner.
      const addressed = command.agentIds[0]!;
      const participantId = command.kind === "followup" || command.taskReference !== undefined || isSubagentId(addressed)
        ? addressed : spawnSubagentId(addressed, "question", input.message.messageId);
      const bounds = { maxParticipants: 1, maxRounds: 1, maxTokens: 64_000, maxCostMinor: 100_000, maxWallTimeMs: 600_000 };
      const specification = createConsultationSpecification({ consultationId, projectId: input.authority.projectId,
        purpose: command.kind === "followup" ? "Interpret the human's reply to this exact Task result." : "Answer the human's direct question.", question: command.description,
        requirementSetVersionId: `human-message:${input.message.messageId}`, templateKind: "managerAuthored",
        requiredPerspectives: ["directQuestion"], participants: [{ logicalAgentId: participantId,
          assignmentId: `project-consultant:${participantId}`, assignmentGeneration: input.projectRevision,
          responsibilityGeneration: input.projectRevision, perspectives: ["directQuestion"] }],
        evidenceRequirements: ["Answer from available context; identify uncertainty and cite sources when used."],
        outputSchemaId: "orchestra.consultation-response.v1", evidenceSchemaId: "orchestra.consultation-evidence.v1",
        bounds, policyBounds: bounds, stopCondition: "Return the answer or the precise missing information. Do not change files or assign work.",
        independentCommitRequired: true, interactionMode: "independentResponses", createdAt: input.message.committedAt });
      if (specification.status !== "ready") throw new Error("HUMAN_QUESTION_CONTRACT_INVALID");
      const authority: ConsultationAuthority = { ...input.authority, permissions: ["consultation:write"] };
      await this.dependencies.consultations.create({ consultationId, expectedVersion: 0,
        sourceMessageId: input.message.messageId, contextReceiptId: `human-message:${input.message.messageId}`,
        specification: specification.specification, idempotencyKey: `human-question:${input.message.messageId}`,
        idempotencyFingerprint: this.dependencies.digest(JSON.stringify([command, input.message.authorId])) }, authority);
      return { consultations: [{ consultationId, participantId, round: 1 }] };
    }
    const prior = await this.dependencies.jira.sourcePlan({ tenantId: input.authority.tenantId,
      projectId: input.authority.projectId, sourceMessageId: input.message.messageId });

    /** Reuse a persisted decision before deriving new repository coordinates from the current request. */
    const decision = prior ?? compileHumanWork(command, input.message, this.dependencies.uuid,
      input.repository === undefined ? undefined : {
        repositoryId: input.repository.repositoryId, repositoryGeneration: input.repository.repositoryGeneration,
        baseCommit: input.repository.headCommit, operation: "work",
      });
    return { consultations: [], work: await this.dependencies.jira.persistPlan({ tenantId: input.authority.tenantId,
      projectId: input.authority.projectId, sourceMessageId: input.message.messageId, managerId: input.managerId,
      humanDirection, decision, authority: input.authority, attachments: input.attachments }) };
  }
}

/** Maps explicit command mode and selected agent IDs into the direct-work contract, preserving authored Task fields and applying the fixed room bounds when requested. */
function compileHumanWork(command: HumanChatCommand, message: ChannelMessage, uuid: (scope: string) => string,
  git?: TaskGitContract): WorkDecision {
  if (command.kind === "research" && command.research !== undefined) return compileResearchRun(command, command.research, message, git);
  const room = command.kind !== "task";
  const title = command.description.replace(/\s+/gu, " ").slice(0, 160);
  const task = command.task;
  // Persisted chatroom commands may still be replayed after admission is retired.
  const mode = command.kind === "chatroom" ? "discuss" : command.kind as "research" | "debate" | "discuss";
  const roomId = `room:${uuid(`human-room:${message.messageId}`)}`;
  // ADR-273: each selected profile spawns one subagent for this command's Task.
  const agentIds = command.agentIds.map((agentId, index) => isSubagentId(agentId) ? agentId
    : spawnSubagentId(agentId, "human", message.messageId, `human-${index + 1}`));
  return { kind: "projectWork", intent: "Record the human's exact direct assignment.", reply: "Direct work assigned to new subagents from the selected profiles. Agent informed for tracking.",
    requirements: { desiredOutcome: command.description,
      requirements: [{ clientRef: "human-request", text: command.description, priority: "P1", priorityRationale: "Explicit human request." }],
      assumptions: [], openQuestions: [] },
    iteration: { title, description: command.description },
    features: agentIds.map((agentId, index) => ({ clientRef: `human-${index + 1}`, kind: task?.kind ?? "investigation",
      action: "work", artifactPolicy: task?.artifactPolicy ?? "evidenceOnly", title, description: command.description, agentId,
      requirementRefs: ["human-request"],
      acceptanceCriteria: task?.acceptanceCriteria ?? [mode === "research"
        ? "Answer the requested research topic with sourced findings and explicit uncertainty."
        : "Contribute a reasoned position and respond to another selected participant's evidence."],
      evidenceRequirements: task?.evidenceRequirements ?? ["Return the committed room contribution references and the sources supporting the conclusion."],
      stopCondition: task?.stopCondition ?? "Stop after the bounded room contribution and required peer response; submit checked findings. Ask the human if blocked.",
      ...(message.attachments === undefined ? {} : { attachmentIds: message.attachments.map(({ attachmentId }) => attachmentId) }),
      ...(!room && git !== undefined ? { git } : {}),
      ...(room ? { deliberation: { sessionId: roomId, topic: command.description, participantAgentIds: agentIds,
        maxContributionsPerParticipant: 4, maxContributionBytes: 4_096,
        chatroom: { roomId, round: 1, mode, deadline: new Date(Date.parse(message.committedAt) + 600_000).toISOString() } } } : {}),
    })) };
}

/**
 * ADR-354: a research run is one ordinary Task for one subagent of the selected profile. A Sources
 * run reads the project in place; an Experiments or Both run works on its own branch of the
 * project's repository when there is one. The journal, not more Tasks, records every attempt.
 */
function compileResearchRun(command: HumanChatCommand, research: NonNullable<HumanChatCommand["research"]>, message: ChannelMessage,
  git?: TaskGitContract): WorkDecision {
  const title = command.description.replace(/\s+/gu, " ").slice(0, 160);
  const profile = command.agentIds[0]!;
  const agentId = isSubagentId(profile) ? profile : spawnSubagentId(profile, "human", message.messageId, "research");
  const experiments = research.method !== "sources";
  const workspace = experiments && git !== undefined;
  const criteria = {
    sources: "Answer the objective with findings that cite the sources you read, keeping source statements, your inferences, contradictions and open questions apart.",
    experiments: "Measure a reproducible baseline with a stable evaluator, test candidates against it and report the best measured result with its evaluation artifact.",
  };
  return { kind: "projectWork", intent: "Record the human's research run.", reply: "Research run started with a new subagent from the selected profile. Agent informed for tracking.",
    requirements: { desiredOutcome: command.description,
      requirements: [{ clientRef: "human-request", text: command.description, priority: "P1", priorityRationale: "Explicit human request." }],
      assumptions: [], openQuestions: [] },
    iteration: { title, description: command.description },
    features: [{ clientRef: "human-research", kind: "investigation", action: "work", artifactPolicy: workspace ? "workspaceChanges" : "evidenceOnly",
      title, description: command.description, agentId, requirementRefs: ["human-request"],
      acceptanceCriteria: [
        ...(research.method === "experiments" ? [] : [criteria.sources]),
        ...(experiments ? [criteria.experiments] : []),
        "Record every step in the research journal with record_research_step, including failed, invalid and rejected attempts and sources that could not be read.",
      ],
      evidenceRequirements: ["The journal steps behind each reported result, and the sources read or evaluation artifacts they cite."],
      stopCondition: "Stop when the objective is answered well enough, further work stops paying off or the human asks you to finish; submit useful partial or negative results. Ask the human when a decision blocks the research.",
      research: { method: research.method, objective: command.description, maxMinutes: research.maxMinutes, maxAttempts: research.maxAttempts },
      ...(message.attachments === undefined ? {} : { attachmentIds: message.attachments.map(({ attachmentId }) => attachmentId) }),
      ...(workspace ? { git } : {}),
    }] };
}
