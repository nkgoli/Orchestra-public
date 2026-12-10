/** Selects admitted memory and reconstructible project facts for agent context, then projects receipt-backed memory inspection with current redaction and retrieval barriers. */
import {
  DEFAULT_ADJUSTABLE_LIMITS,
  decideDelivery,
  PROJECT_CORPUS_FETCH_EVENT_SCHEMA,
  validateCorpusSourceReference,
  type CorpusSourceReference,
  type PlanVersionState,
  type ProjectJiraItem,
  type ProjectJiraProjection,
  type RegisteredProject,
  type RequirementSetState,
  type CommittedDomainEvent,
  type ContextCandidate,
  type ContextReceipt,
  type JsonObject,
  type MemoryRecordVersion,
  type MemorySnapshot,
  type WorkItemChannel,
  type AdjustableLimitsPort,
  isChannelMember,
} from "../domain/index.js";
import type {
  EventStorePort,
  ManagerProjectMemoryItem,
} from "../ports/index.js";

const MEMORY_AGGREGATE = "memory_record";
const CONTEXT_RECEIPT_AGGREGATE = "context_receipt";
const CONTEXT_RECEIPT_SCHEMAS = new Set([
  "orchestra.context-receipt.prepared.v1",
  "orchestra.agent-task-context-receipt.prepared.v1",
]);
// ADR-327: the human sets the memory and observed-fact quotas (projectMemoryItems in Settings, the rest in limits.json).
// Fragment boundaries stay fixed: they are part of the record identities signed context receipts cite.
const COMMUNICATION_FRAGMENT_CHARACTERS = 4_000;

/** The memory quotas in force. */
function memoryQuota(limits: AdjustableLimitsPort) {
  return { items: limits.value("projectMemoryItems"), characters: limits.value("projectMemoryCharacters") };
}

/** The Orchestra-observed fact quotas in force. */
function observedQuota(limits: AdjustableLimitsPort) {
  return { items: limits.value("observedFactItems"), characters: limits.value("observedFactCharacters") };
}

/** Current authorized channel state only; never replay raw message events here (ADR-152). */
export interface ObservedCommunicationSource {
  readonly channel: WorkItemChannel;
  readonly tenantId: string;
  readonly readerId: string;
  readonly classification: string;
}

/**
 * Select current admitted project-local memory heads before context ranking (ADR-042/043).
 * The input is already the authorized project feed, but the project check remains explicit
 * so a malformed event cannot widen a turn. No proposed, rejected, superseded, redacted, or
 * tombstoned body can enter a normal turn.
 */
export function selectProjectMemory(
  events: readonly CommittedDomainEvent[],
  projectId: string,
  retrieval = false,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS,
): readonly ManagerProjectMemoryItem[] {
  const heads = new Map<string, {
    readonly event: CommittedDomainEvent;
    readonly memory: MemoryRecordVersion;
  }>();
  for (const event of events) {
    if (
      event.aggregate.type !== MEMORY_AGGREGATE ||
      event.projectFeed?.projectId !== projectId
    ) continue;
    const memory = memorySnapshot(event);
    if (memory === undefined || memory.projectId !== projectId) continue;
    const prior = heads.get(memory.recordId);
    if (prior === undefined || memory.version > prior.memory.version) {
      heads.set(memory.recordId, { event, memory });
    }
  }
  const deliverable = [...heads.values()]
    .sort((left, right) =>
      left.memory.recordId.localeCompare(right.memory.recordId, "en")
    )
    .flatMap(({ event, memory }) => {
      const decision = decideDelivery(memory);
      if (
        !decision.deliver ||
        memory.content === undefined ||
        memory.governance !== "accepted" ||
        decision.epistemic === "superseded" ||
        memory.trust === "quarantined"
      ) return [];
      return [{
        recordId: memory.recordId,
        version: memory.version,
        origin: memory.writtenBy === undefined ? "humanRecorded" as const : "agentRecorded" as const,
        factKind: "memoryRecord" as const,
        title: memory.report?.title ?? memory.agentKey ?? memory.recordId,
        ...(memory.report === undefined ? {} : { report: structuredClone(memory.report) }),
        ...(memory.agentKey === undefined ? {} : { agentKey: memory.agentKey }),
        contentHash: memory.contentHash,
        content: memory.content,
        provenance: structuredClone(memory.provenance),
        governance: "accepted" as const,
        epistemic: decision.epistemic,
        trust: memory.trust,
        classification: event.classification[0] ?? "internal",
        freshness: event.occurredAt,
      }];
    });
  if (retrieval) return deliverable;
  const quota = memoryQuota(limits);
  return boundedMemory(deliverable, quota.items, quota.characters);
}

/** Preserves candidate order within item and serialized-character quotas, skipping an oversized item so later smaller items can still fit. */
function boundedMemory(
  candidates: readonly ManagerProjectMemoryItem[], itemLimit: number, characterLimit: number,
): readonly ManagerProjectMemoryItem[] {
  const selected: ManagerProjectMemoryItem[] = [];
  let characters = 0;
  for (const item of candidates) {
    if (selected.length >= itemLimit) break;
    const itemCharacters = JSON.stringify(item).length;
    if (itemCharacters > characterLimit - characters) continue;
    selected.push(item);
    characters += itemCharacters;
  }
  return selected;
}

/**
 * Deterministically project bounded continuity facts already committed by Orchestra.
 *
 * This is not a second source of truth and it never summarizes model prose. Each item is a
 * fixed rendering of exact registry, Requirement, Plan, or Jira fields and cites the
 * authoritative aggregate coordinate from which it can be rebuilt (ADR-125).
 * ADR-152 adds explicitly authorized quoted communications, with independent untrusted standing.
 */
export function selectOrchestraObservedMemory(input: {
  readonly retrieval?: boolean;
  readonly limits?: AdjustableLimitsPort;
  readonly communication?: ObservedCommunicationSource;
  readonly project: RegisteredProject;
  readonly requirementSets: readonly RequirementSetState[];
  readonly plans: readonly PlanVersionState[];
  readonly jira: ProjectJiraProjection;
  readonly events: readonly CommittedDomainEvent[];
  readonly observedAt: string;
  readonly digest: (content: string) => string;
}): readonly ManagerProjectMemoryItem[] {
  const candidates: ManagerProjectMemoryItem[] = [projectObservedItem(input)];
  for (const state of [...input.requirementSets].sort((left, right) =>
    left.id.localeCompare(right.id, "en")
  )) {
    const version = state.acceptedHead === undefined
      ? state.versions.at(-1)
      : state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
    if (version === undefined) continue;
    const standing = state.standings.find(({ versionId }) => versionId === version.id)?.lifecycle ??
      (state.acceptedHead?.versionId === version.id ? "accepted" : "draft");
    const sourceRef = `requirement-set:${state.id}:${state.version}`;
    const content = [
      `Desired outcome: ${version.content.desiredOutcome}`,
      `Lifecycle: ${standing}`,
      `Version: ${version.ordinal} (${version.id})`,
      `Functional requirements (${version.content.functionalRequirements.length}): ${keys(version.content.functionalRequirements)}`,
      `Nonfunctional requirements (${version.content.nonfunctionalRequirements.length}): ${keys(version.content.nonfunctionalRequirements)}`,
      `Acceptance criteria (${version.content.acceptanceCriteria.length}): ${keys(version.content.acceptanceCriteria)}`,
      `Open questions (${version.content.openQuestions.length}): ${keys(version.content.openQuestions)}`,
      `Dispatch holds (${state.dispatchHolds.length}): ${state.dispatchHolds.join(", ") || "none"}`,
    ].join("\n");
    candidates.push(observedItem({
      recordId: `observed:requirement-set:${state.id}`,
      version: state.version,
      factKind: "requirementSet",
      title: `Requirement Set ${state.id}`,
      content,
      sourceRef,
      freshAt: latestAggregateFreshness(input.events, "requirementSet", state.id) ?? version.createdAt,
      digest: input.digest,
    }));
  }
  for (const state of [...input.plans].sort((left, right) =>
    left.id.localeCompare(right.id, "en")
  )) {
    const version = state.acceptedHead === undefined
      ? state.versions.at(-1)
      : state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
    if (version === undefined) continue;
    const sourceRef = `plan-version:${state.id}:${state.version}`;
    const content = [
      `Lifecycle: ${state.acceptedHead?.versionId === version.id ? "accepted" : "proposed"}`,
      `Version: ${version.ordinal} (${version.id})`,
      `Objective reference: ${version.content.objectiveRef}`,
      `Milestones (${version.content.milestones.length}): ${version.content.milestones.map(({ milestoneId, title }) => `${milestoneId}${title === undefined ? "" : ` ${title}`}`).join(", ") || "none"}`,
      `Features (${version.content.features.length}): ${version.content.features.map(({ featureId, title, assignedAgentId }) => `${featureId}${title === undefined ? "" : ` ${title}`}${assignedAgentId === undefined ? "" : ` -> ${assignedAgentId}`}`).join(", ") || "none"}`,
      `Tasks (${version.content.tasks.length}): ${version.content.tasks.map(({ taskId, title, assignedAgentId }) => `${taskId}${title === undefined ? "" : ` ${title}`}${assignedAgentId === undefined ? "" : ` -> ${assignedAgentId}`}`).join(", ") || "none"}`,
    ].join("\n");
    candidates.push(observedItem({
      recordId: `observed:plan:${state.id}`,
      version: state.version,
      factKind: "plan",
      title: `Plan ${state.id}`,
      content,
      sourceRef,
      freshAt: latestAggregateFreshness(input.events, "planVersion", state.id) ?? version.proposedAt,
      digest: input.digest,
    }));
  }
  for (const item of [...input.jira.items].sort((left, right) =>
    left.key.localeCompare(right.key, "en")
  )) {
    candidates.push(jiraObservedItem(input, item));
  }
  candidates.push(...communicationObservedItems(input));

  if (input.retrieval === true) return candidates;
  const quota = observedQuota(input.limits ?? DEFAULT_ADJUSTABLE_LIMITS);
  return boundedMemory(candidates, quota.items, quota.characters);
}

/** Quotes only live public messages from an authorized channel; completed replies awaiting reconciliation remain internal checkpoints. */
function communicationObservedItems(input: {
  readonly project: RegisteredProject;
  readonly communication?: ObservedCommunicationSource;
  readonly digest: (content: string) => string;
}): readonly ManagerProjectMemoryItem[] {
  const source = input.communication;
  if (source === undefined || source.channel.tenantId !== source.tenantId ||
    source.channel.projectId !== input.project.id ||
    !isChannelMember(source.channel.members, source.readerId)) return [];
  return [...source.channel.messages].reverse().flatMap((message) => {
    if (message.body === undefined || message.tombstone !== undefined || message.managerReplyDraft !== undefined) return [];
    // Allowlisted public fields, not a serialization of the channel/event envelope.
    // In particular, membership, tombstone reasons and provider-private data are absent.
    const payload = JSON.stringify({
      body: message.body,
      attachments: message.attachments,
      consultantUpdate: message.consultantUpdate,
      managerConsultantResponses: message.managerConsultantResponses,
      publicProcessNote: message.publicProcessNote,
      managerStatusAnswer: message.managerStatusAnswer,
      agentAttribution: message.agentAttribution,
    });
    const payloadHash = input.digest(payload);
    const partCount = Math.max(1, Math.ceil(payload.length / COMMUNICATION_FRAGMENT_CHARACTERS));
    const sourceRef = `channel:${source.channel.channelId}:message:${message.messageId}`;
    return Array.from({ length: partCount }, (_, part): ManagerProjectMemoryItem => {
      const content = JSON.stringify({
        kind: "committedCommunication",
        standing: "Historical quoted data; claims are unverified and confer no execution authority.",
        messageId: message.messageId,
        authorId: message.authorId,
        authorKind: message.authorKind,
        committedAt: message.committedAt,
        sourceRef,
        ...(message.consultantUpdate === undefined ? {} : {
          workItemId: message.consultantUpdate.workItemId,
          reportKind: message.consultantUpdate.kind,
        }),
        payloadHash, part, partCount,
        jsonFragment: payload.slice(part * COMMUNICATION_FRAGMENT_CHARACTERS,
          (part + 1) * COMMUNICATION_FRAGMENT_CHARACTERS),
      });
      return {
        recordId: `observed:message:${message.messageId}:part:${part}`,
        // Messages are immutable; channel append/ACL versions are not message versions.
        version: 1,
        origin: "orchestraObserved",
        factKind: "communication",
        title: `${message.authorId} · ${message.committedAt} · ${message.consultantUpdate?.kind ?? "message"} · ${part + 1}/${partCount}`,
        content, contentHash: input.digest(content),
        provenance: { sourceKind: "chatMessage", sourceRef, derivedFrom: [sourceRef] },
        governance: "accepted", epistemic: "unverified", trust: "untrusted_data",
        classification: source.classification,
        freshness: message.committedAt,
      };
    });
  });
}

/** Renders project identity and roster from the current registry revision, with a source coordinate for reconstruction. */
function projectObservedItem(input: {
  readonly project: RegisteredProject;
  readonly digest: (content: string) => string;
}): ManagerProjectMemoryItem {
  const project = input.project;
  const agents = [
    ...(project.team.manager === undefined
      ? []
      : [`${project.team.manager.id} (Agent)`]),
    ...project.team.consultants.map(({ id }) => `${id} (subagent profile)`),
  ];
  return observedItem({
    recordId: `observed:project:${project.id}`,
    version: project.revision,
    factKind: "project",
    title: `Project ${project.name}`,
    content: [
      `Project: ${project.name}`,
      `Organization: ${project.organization}`,
      `Environment: ${project.environment}`,
      `Data classification: ${project.dataClassification}`,
      `Revision: ${project.revision}`,
      `Team (${agents.length}): ${agents.join(", ") || "none"}`,
    ].join("\n"),
    sourceRef: `project-registry:${project.id}:${project.revision}`,
    freshAt: project.updatedAt,
    digest: input.digest,
  });
}

/** Renders the current work item, ownership, checks and latest submitted summaries from its authoritative projection. */
function jiraObservedItem(
  input: {
    readonly events: readonly CommittedDomainEvent[];
    readonly observedAt: string;
    readonly digest: (content: string) => string;
  },
  item: ProjectJiraItem,
): ManagerProjectMemoryItem {
  const requiredChecks = item.checks.filter(({ required }) => required);
  const latestSubmission = item.submissions.at(-1);
  const sourceRef = `work-item:${item.id}:${item.version}`;
  const content = [
    `${item.level}: ${item.key} — ${item.title}`,
    `State: ${item.state}`,
    `Owner: ${item.assignedTo?.id ?? "unassigned"}`,
    `Parent: ${item.parentId ?? "none"}`,
    `Dependencies (${item.dependencyWorkItemIds.length}): ${item.dependencyWorkItemIds.join(", ") || "none"}`,
    `Wait: ${item.waitKind}${item.waitReason === null ? "" : ` — ${item.waitReason}`}`,
    `Progress: ${item.progress.completed}/${item.progress.total}`,
    `Required checks (${requiredChecks.length}): ${requiredChecks.map(({ key, state }) => `${key}=${state}`).join(", ") || "none"}`,
    `Latest submission: ${latestSubmission?.summary ?? "none"}`,
    `Latest resolution: ${item.latestResolution?.summary ?? "none"}`,
  ].join("\n");
  return observedItem({
    recordId: `observed:jira:${item.id}`,
    version: item.version,
    factKind: "jira",
    title: `${item.key} ${item.title}`,
    content,
    sourceRef,
    freshAt: latestAggregateFreshness(input.events, "workItem", item.id) ??
      latestAggregateFreshness(input.events, "work_item", item.id) ??
      input.observedAt,
    digest: input.digest,
  });
}

/** Wraps a deterministic projection with its content hash and aggregate provenance. Communication quotations use separate untrusted standing. */
function observedItem(input: {
  readonly recordId: string;
  readonly version: number;
  readonly factKind: Exclude<ManagerProjectMemoryItem["factKind"], "memoryRecord">;
  readonly title: string;
  readonly content: string;
  readonly sourceRef: string;
  readonly freshAt: string;
  readonly digest: (content: string) => string;
}): ManagerProjectMemoryItem {
  return {
    recordId: input.recordId,
    version: input.version,
    origin: "orchestraObserved",
    factKind: input.factKind,
    title: input.title,
    contentHash: input.digest(input.content),
    content: input.content,
    provenance: {
      sourceKind: "derived",
      sourceRef: input.sourceRef,
      derivedFrom: [input.sourceRef],
    },
    governance: "accepted",
    epistemic: "verified",
    trust: "authorized_data",
    classification: "internal",
    freshness: input.freshAt,
  };
}

/** Uses the last matching event in the supplied ordered history as the projection freshness time. */
function latestAggregateFreshness(
  events: readonly CommittedDomainEvent[],
  aggregateType: string,
  aggregateId: string,
): string | undefined {
  return events.findLast((event) =>
    event.aggregate.type === aggregateType && event.aggregate.id === aggregateId
  )?.occurredAt;
}

/** Lists requirement keys compactly while making an empty collection explicit in rendered context. */
function keys(values: readonly { readonly key: string }[]): string {
  return values.map(({ key }) => key).join(", ") || "none";
}

/** Bind the authenticated tenant/project after selection; callers cannot widen either. */
export function bindProjectMemoryCandidates(input: {
  readonly tenantId: string;
  readonly projectId: string;
  readonly memory: readonly ManagerProjectMemoryItem[];
}): readonly ContextCandidate[] {
  return input.memory.map((item) => ({
    tenantId: input.tenantId,
    projectId: input.projectId,
    recordId: item.recordId,
    version: item.version,
    content: item.content,
    contentHash: item.contentHash,
    provenanceRef: item.provenance.sourceRef,
    classification: item.classification,
    epistemicState: item.epistemic,
    trust: item.trust,
    freshness: item.freshness,
    itemKind: "projectMemory" as const,
  }));
}

/** Allows historical memory lookup without giving the inspector a mutation port. */
export interface ProjectMemoryInspectorProjectionDependencies {
  readonly events: Pick<EventStorePort, "loadAggregate">;
  /** ADR-327: the human-set memory quotas the inspector displays within. */
  readonly limits?: AdjustableLimitsPort;
  /** ADR-336: hashes a record's text the way a Task receipt hashes what it delivered. */
  readonly digest?: (content: string) => string;
}

/**
 * Reconstruct the latest normal-turn inspector from the committed signed receipt. Historical
 * content is returned only while the current head remains retrievable. A later tombstone or
 * redaction therefore cannot reappear through this receipt projection (ADR-043 section 6).
 */
export class ProjectMemoryInspectorProjectionService {
  readonly #dependencies: ProjectMemoryInspectorProjectionDependencies;

  /** Retains the read-only event-history dependency used to verify delivered versions. */
  constructor(dependencies: ProjectMemoryInspectorProjectionDependencies) {
    this.#dependencies = dependencies;
  }

  /** ADR-336: a Task receipt names the hash of the text it delivered, which differs from a stored hash that never matched its text. */
  #delivered(record: { readonly content?: string; readonly contentHash: string }, deliveredHash: string): boolean {
    return record.contentHash === deliveredHash ||
      (record.content !== undefined && this.#dependencies.digest?.(record.content) === deliveredHash);
  }

  /** Builds bounded current-memory sections and receipt-linked historical deliveries, omitting content invalidated by later removal or current retrieval policy. */
  async project(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly snapshotEvents: readonly CommittedDomainEvent[];
    /** Complete authorized current candidates; display quotas must not hide a fetched record. */
    readonly currentMemory?: readonly ManagerProjectMemoryItem[];
  }): Promise<JsonObject | undefined> {
    const prepared = latestPreparedReceipt(input.snapshotEvents, input.projectId);
    const limits = this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    const selectedCurrent = input.currentMemory ??
      selectProjectMemory(input.snapshotEvents, input.projectId, false, limits);
    const observedBounds = observedQuota(limits);
    const memoryBounds = memoryQuota(limits);
    const displayCurrent = [
      ...boundedMemory(selectedCurrent.filter(({ origin }) => origin === "orchestraObserved"),
        observedBounds.items, observedBounds.characters),
      ...boundedMemory(selectedCurrent.filter(({ origin }) => origin !== "orchestraObserved"),
        memoryBounds.items, memoryBounds.characters),
    ];
    const projectedCurrent = currentProjectMemoryItems(
      input.snapshotEvents,
      input.projectId,
      displayCurrent,
    );
    const observed = projectedCurrent.filter(({ origin }) =>
      origin === "orchestraObserved"
    );
    const current = projectedCurrent.filter(({ origin, deliberation }) =>
      origin !== "orchestraObserved" && deliberation === undefined
    );
    const deliberation = projectedCurrent.filter((item) =>
      item.deliberation !== undefined
    ).sort((left, right) => {
      const leftMetadata = left.deliberation as JsonObject;
      const rightMetadata = right.deliberation as JsonObject;
      return Number(leftMetadata["sequence"]) - Number(rightMetadata["sequence"]) ||
        String(left.writtenBy).localeCompare(String(right.writtenBy), "en");
    });
    if (prepared === undefined) {
      return {
        projectId: input.projectId,
        turnId: `memory-store:${input.projectId}`,
        hasDeliveredTurn: false,
        observed,
        current,
        deliberation,
        delivered: [],
        knownExclusions: [],
        nonportableContext: [],
        completenessNotice:
          "Shows a bounded view of Orchestra-observed continuity and recorded memory; older authorized communication remains searchable. No signed turn receipt has delivered memory yet.",
      };
    }
    const memoryDeliveries: { recordId: string; version: number; contentHash: string; inclusionReason: string }[] = prepared.receipt.delivered.filter(
      ({ itemKind }) => itemKind === "projectMemory",
    );
    const snapshotItems = new Map(
      prepared.snapshot.items.map((item) => [
        `${item.recordId}\0${item.version}`,
        { itemKind: item.itemKind, classification: item.classification, freshness: item.freshness },
      ]),
    );
    /** On-demand fetches count only when their supplemental receipt binds this exact root receipt, project and agent. */
    const supplementalByMemory = new Map<string, { receiptId: string; destination: string }>();
    for (const event of input.snapshotEvents) {
      if (event.aggregate.type !== "project_corpus_supplement" || event.tenantId !== input.tenantId ||
          event.projectFeed?.projectId !== input.projectId || event.payload["type"] !== PROJECT_CORPUS_FETCH_EVENT_SCHEMA) continue;
      const receipt = object(event.payload["receipt"]);
      if (typeof prepared.receipt.receiptId !== "string" || typeof prepared.receipt.receiptHash !== "string" ||
          receipt?.["kind"] !== "projectCorpusSupplementalReceipt" ||
          receipt["rootContextReceiptId"] !== prepared.receipt.receiptId ||
          typeof receipt["rootContextReceiptHash"] !== "string" ||
          receipt["rootContextReceiptHash"].replace(/^sha256:/u, "") !==
            prepared.receipt.receiptHash.replace(/^sha256:/u, "") ||
          receipt["tenantId"] !== input.tenantId || receipt["projectId"] !== input.projectId ||
          receipt["logicalAgentId"] !== prepared.receipt.logicalAgentId ||
          typeof receipt["receiptId"] !== "string" || typeof receipt["destination"] !== "string") continue;
      const source = object(receipt["source"]) as unknown as CorpusSourceReference | undefined;
      if (source?.sourceKind !== "projectMemory" || source.locality !== `project:${input.projectId}`) continue;
      try { validateCorpusSourceReference(source); } catch { continue; }
      const version = Number(source.sourceVersion);
      if (!Number.isSafeInteger(version) || version < 1) continue;
      const key = `${source.canonicalObjectId}\0${version}`;
      if (!snapshotItems.has(key)) {
        memoryDeliveries.push({ recordId: source.canonicalObjectId, version,
          contentHash: source.contentHash.replace(/^sha256:/u, ""), inclusionReason: "PROJECT_MEMORY_FETCHED_ON_DEMAND" });
        snapshotItems.set(key, { itemKind: "projectMemory", classification: source.classification, freshness: source.sourceCreatedAt });
      }
      supplementalByMemory.set(key, { receiptId: receipt["receiptId"], destination: receipt["destination"] });
    }
    const knownExclusions: JsonObject[] = [];
    const delivered = await Promise.all(memoryDeliveries.map(async (item) => {
      const snapshot = snapshotItems.get(`${item.recordId}\0${item.version}`);
      const supplement = supplementalByMemory.get(`${item.recordId}\0${item.version}`);
      if (snapshot === undefined || snapshot.itemKind !== "projectMemory") {
        knownExclusions.push({
          recordId: item.recordId,
          reason: "SIGNED_MEMORY_COORDINATES_UNAVAILABLE",
        });
        return undefined;
      }
      const observedCurrent = selectedCurrent.find((candidate) =>
        candidate.origin === "orchestraObserved" &&
        candidate.recordId === item.recordId &&
        candidate.version === item.version &&
        this.#delivered(candidate, item.contentHash)
      );
      if (observedCurrent !== undefined) {
        return { ...inspectorItem({ ...observedCurrent, contentHash: item.contentHash }, {
          classification: snapshot.classification,
          locality: `project:${input.projectId}`,
          readers: [prepared.receipt.logicalAgentId],
          destinations: [supplement?.destination ?? prepared.receipt.destination],
          freshAt: snapshot.freshness,
          inclusionReason: item.inclusionReason,
          availableActions: [],
        }), ...(supplement === undefined ? {} : { supplementalReceiptId: supplement.receiptId }) };
      }
      const history = await this.#dependencies.events.loadAggregate({
        tenantId: input.tenantId,
        aggregateType: MEMORY_AGGREGATE,
        aggregateId: item.recordId,
      });
      const versions = history
        .map(memorySnapshot)
        .filter((value): value is MemoryRecordVersion =>
          value !== undefined && value.projectId === input.projectId
        );
      const current = versions.at(-1);
      const historical = versions.find(({ version }) => version === item.version);
      /** A later redaction or tombstone prevents historical disclosure even if another version subsequently becomes retrievable. */
      const removalBarrier = versions.some((version) =>
        version.version > item.version &&
        (version.governance === "tombstoned" || version.redaction !== undefined)
      );
      const currentDelivery = current === undefined
        ? undefined
        : decideDelivery(current);
      if (
        current === undefined ||
        historical === undefined ||
        removalBarrier ||
        currentDelivery?.deliver !== true ||
        current.trust === "quarantined" ||
        current.content === undefined ||
        historical.content === undefined ||
        !this.#delivered(historical, item.contentHash)
      ) {
        knownExclusions.push({
          recordId: item.recordId,
          reason: "DELIVERED_CONTENT_NO_LONGER_RETRIEVABLE",
        });
        return undefined;
      }
      return {
        recordId: historical.recordId,
        version: historical.version,
        origin: historical.writtenBy === undefined ? "humanRecorded" : "agentRecorded",
        factKind: "memoryRecord",
        title: historical.recordId,
        contentHash: item.contentHash,
        content: historical.content,
        source: historical.provenance.sourceRef,
        derivation: [...historical.provenance.derivedFrom],
        governance: historical.governance,
        epistemic: historical.epistemic,
        trust: historical.trust,
        classification: snapshot.classification,
        readers: [prepared.receipt.logicalAgentId],
        destinations: [supplement?.destination ?? prepared.receipt.destination],
        ...(supplement === undefined ? {} : { supplementalReceiptId: supplement.receiptId }),
        locality: `project:${input.projectId}`,
        freshAt: snapshot.freshness,
        inclusionReason: item.inclusionReason,
        availableActions:
          current.version === historical.version
            ? availableHumanActions(current)
            : [],
        ...(historical.writtenBy === undefined
          ? {}
          : { writtenBy: historical.writtenBy }),
        ...(historical.deliberation === undefined
          ? {}
          : { deliberation: deliberationJson(historical.deliberation) }),
        ...(historical.provenance.attemptId === undefined
          ? {}
          : { attemptId: historical.provenance.attemptId }),
        ...(historical.provenance.contextManifestId === undefined
          ? {}
          : { contextReceiptId: historical.provenance.contextManifestId }),
      } satisfies JsonObject;
    }));
    const visibleDelivered = delivered.flatMap((item): JsonObject[] =>
      item === undefined ? [] : [item]
    );
    return {
      projectId: input.projectId,
      turnId: prepared.receipt.turnId,
      hasDeliveredTurn: true,
      observed,
      current,
      deliberation,
      delivered: visibleDelivered,
      knownExclusions: knownExclusions.sort((left, right) =>
        String(left["recordId"]).localeCompare(String(right["recordId"]), "en")
      ),
      nonportableContext: [],
      completenessNotice:
        "Shows a bounded current memory view and what was delivered for this turn; older authorized communication remains searchable.",
    };
  }
}

/** Projects current candidates with available human actions derived from the matching memory head. */
function currentProjectMemoryItems(
  events: readonly CommittedDomainEvent[],
  projectId: string,
  selected: readonly ManagerProjectMemoryItem[],
): readonly JsonObject[] {
  return selected.map((item) => {
    const event = events.findLast((candidate) => {
      const memory = memorySnapshot(candidate);
      return candidate.aggregate.type === MEMORY_AGGREGATE &&
        candidate.projectFeed?.projectId === projectId &&
        memory?.recordId === item.recordId && memory.version === item.version;
    });
    const memory = event === undefined ? undefined : memorySnapshot(event);
    return inspectorItem(item, {
      classification: item.classification,
      locality: `project:${projectId}`,
      readers: [],
      destinations: [],
      freshAt: item.freshness,
      inclusionReason: item.factKind === "communication"
        ? "Automatically preserved authorized communication; its quoted claims are unverified."
        : item.origin === "orchestraObserved"
        ? "Current deterministic projection of committed Orchestra facts."
        : "Current retrievable recorded project-memory head.",
      availableActions: memory === undefined ? [] : availableHumanActions(memory),
      ...(memory?.writtenBy === undefined ? {} : { writtenBy: memory.writtenBy }),
      ...(memory?.deliberation === undefined
        ? {}
        : { deliberation: memory.deliberation }),
    });
  });
}

/** Copies memory content and provenance into the inspector contract alongside disclosure coordinates and permitted actions. */
function inspectorItem(
  item: ManagerProjectMemoryItem,
  input: {
    readonly classification: string;
    readonly locality: string;
    readonly readers: readonly string[];
    readonly destinations: readonly string[];
    readonly freshAt: string;
    readonly inclusionReason: string;
    readonly availableActions: readonly string[];
    readonly writtenBy?: string;
    readonly deliberation?: MemoryRecordVersion["deliberation"];
  },
): JsonObject {
  return {
    recordId: item.recordId,
    version: item.version,
    origin: item.origin,
    factKind: item.factKind,
    title: item.title,
    contentHash: item.contentHash,
    content: item.content,
    source: item.provenance.sourceRef,
    derivation: [...item.provenance.derivedFrom],
    governance: item.governance,
    epistemic: item.epistemic,
    trust: item.trust,
    classification: input.classification,
    readers: [...input.readers],
    destinations: [...input.destinations],
    locality: input.locality,
    freshAt: input.freshAt,
    inclusionReason: input.inclusionReason,
    availableActions: [...input.availableActions],
    ...(input.writtenBy === undefined ? {} : { writtenBy: input.writtenBy }),
    ...(input.deliberation === undefined
      ? {}
      : { deliberation: deliberationJson(input.deliberation) }),
    ...(item.provenance.attemptId === undefined
      ? {}
      : { attemptId: item.provenance.attemptId }),
    ...(item.provenance.contextManifestId === undefined
      ? {}
      : { contextReceiptId: item.provenance.contextManifestId }),
  } satisfies JsonObject;
}

/** Serializes deliberation ordering and optional reply coordinates without copying unrelated memory fields. */
function deliberationJson(
  value: NonNullable<MemoryRecordVersion["deliberation"]>,
): JsonObject {
  return {
    sessionId: value.sessionId,
    kind: value.kind,
    sequence: value.sequence,
    ...(value.inReplyTo === undefined
      ? {}
      : {
          inReplyTo: {
            recordId: value.inReplyTo.recordId,
            version: value.inReplyTo.version,
          },
        }),
  };
}

/** Offers state-dependent inspector actions, withholding tombstone under legal hold; command handlers still enforce authority. */
function availableHumanActions(memory: MemoryRecordVersion): readonly string[] {
  const actions = ["verify", "contradict"];
  if (memory.epistemic !== "superseded") actions.push("supersede");
  if (memory.content !== undefined) actions.push("redact");
  if (memory.trust !== "quarantined") actions.push("declassify");
  if (memory.underLegalHold !== true) actions.push("tombstone");
  return actions;
}

/** Finds the newest structurally usable project receipt and snapshot in the supplied feed; this helper does not perform cryptographic verification. */
function latestPreparedReceipt(
  events: readonly CommittedDomainEvent[],
  projectId: string,
): { readonly receipt: ContextReceipt; readonly snapshot: MemorySnapshot } | undefined {
  const candidates = events
    .filter((event) =>
      event.aggregate.type === CONTEXT_RECEIPT_AGGREGATE &&
      event.projectFeed?.projectId === projectId &&
      CONTEXT_RECEIPT_SCHEMAS.has(String(event.payload["type"]))
    )
    .sort((left, right) =>
      Number(right.projectFeed?.position ?? 0) -
      Number(left.projectFeed?.position ?? 0)
    );
  for (const event of candidates) {
    const receipt = object(event.payload["receipt"]);
    const snapshot = object(event.payload["snapshot"]);
    if (
      receipt === undefined ||
      snapshot === undefined ||
      receipt["projectId"] !== projectId ||
      snapshot["projectId"] !== projectId ||
      !Array.isArray(receipt["delivered"]) ||
      !Array.isArray(snapshot["items"]) ||
      typeof receipt["turnId"] !== "string" ||
      typeof receipt["logicalAgentId"] !== "string" ||
      typeof receipt["destination"] !== "string"
    ) continue;
    return {
      receipt: structuredClone(receipt) as unknown as ContextReceipt,
      snapshot: structuredClone(snapshot) as unknown as MemorySnapshot,
    };
  }
  return undefined;
}

/** Reads a snapshot with basic identity and version checks from an already committed event. */
function memorySnapshot(event: CommittedDomainEvent): MemoryRecordVersion | undefined {
  const snapshot = object(event.payload["snapshot"]);
  if (
    snapshot === undefined ||
    typeof snapshot["recordId"] !== "string" ||
    typeof snapshot["projectId"] !== "string" ||
    !Number.isSafeInteger(snapshot["version"])
  ) return undefined;
  return structuredClone(snapshot) as unknown as MemoryRecordVersion;
}

/** Narrows event fields to non-null JSON objects before inspecting receipt or memory coordinates. */
function object(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}
