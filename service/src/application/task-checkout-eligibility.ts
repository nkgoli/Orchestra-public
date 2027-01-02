/** Metadata-only retention policy: uncertainty keeps physical Task custody in place. */
import { isFeatureCheckout, type WorkItemState } from "../domain/index.js";
import type { ProjectGitTaskCheckout } from "../ports/index.js";
import type { ManagerAttentionState, ManagerCommandReceipt } from "./manager-attention-service.js";
import type { ManagerHierarchyCommandState } from "./manager-hierarchy-command-journal-service.js";
import { MANAGER_MCP_COMMANDS } from "./manager-mcp-commands.js";

/** Pending commands protect their recorded targets, not every checkout in a working project. */
export function pendingTaskCheckoutReferences(
  records: readonly Pick<ManagerHierarchyCommandState, "status" | "command" | "completedStepIds">[],
  requests: readonly { readonly requestId: string; readonly workItemIds: readonly string[] }[] = [],
): { readonly protectedWorkItemIds: readonly string[]; readonly protectedSharedCheckoutIds: readonly string[];
  readonly protectedCandidateIds: readonly string[]; readonly protectAll: boolean } {
  const workItems = new Set<string>(), shared = new Set<string>(), candidates = new Set<string>(), requestIds = new Set<string>();
  let uncertain = false;
  const object = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const text = (value: unknown, target: Set<string>): void => {
    if (typeof value !== "string" || value.length === 0 || value.includes("\0")) uncertain = true;
    else target.add(value);
  };
  const singular = new Set(["workItemId", "targetWorkItemId", "subjectWorkItemId", "reviewWorkItemId", "fixWorkItemId", "supersedesFeatureId"]);
  const plural = new Set(["workItemIds", "sourceWorkItemIds", "dependencyWorkItemIds", "completedWorkItemIds", "cancelledWorkItemIds", "otherWorkItemIds"]);
  // Follow only persisted contract containers. Text, HTML, attachment payloads and
  // runtime proofs are never searched for Task IDs or interpreted as custody.
  const containers = new Set(["actions", "features", "assignments", "tasks", "stages", "phases", "git", "executionContract",
    "reviewTask", "reviewSubject", "baseCandidate", "sourceCandidates", "replaces", "candidate", "binding", "source", "sources", "consultantResponses"]);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const entry of value) visit(entry); return; }
    const row = object(value);
    if (row === undefined) { uncertain = true; return; }
    for (const [key, child] of Object.entries(row)) {
      if (singular.has(key)) text(child, workItems);
      else if (plural.has(key)) {
        if (!Array.isArray(child)) uncertain = true;
        else for (const id of child) text(id, workItems);
      } else if (key === "sharedCheckout") text(child, shared);
      else if (key === "candidateId") text(child, candidates);
      else if (key === "fixOf" || key === "fixes") text(child, requestIds);
      else if (containers.has(key)) visit(child);
    }
  };
  const decisionKinds = new Set(["statusAnswer", "outputActions", "conversation", "projectWork", "jiraActions", "requirementActions", "consultationActions", "planActions"]);
  const targetTools = new Set(["respond_to_agent", "retry_work", "repair_work", "accept_work", "request_changes", "stop_work", "restart_work"]);
  for (const record of records) {
    if (record.status === "completed") continue;
    for (const step of record.completedStepIds) if (step.startsWith("work-item:")) text(step.slice("work-item:".length), workItems);
    const command = record.command;
    const kind = command["commandKind"];
    if (kind === "managerMcp") {
      const name = command["command"], args = object(command["arguments"]);
      if (typeof name !== "string" || !(MANAGER_MCP_COMMANDS as readonly string[]).includes(name) || args === undefined) uncertain = true;
      else {
        if (targetTools.has(name)) text(args["workItemId"], workItems);
        // Diagram/design/plan payloads contain authored data, not Task custody.
        if (targetTools.has(name) || name === "delegate_work") visit(args);
      }
    } else if (kind === "managedActivation") {
      text(command["workItemId"], workItems);
      if (command["binding"] !== undefined) visit(command["binding"]);
    } else if (kind === "humanTaskReply") {
      const envelope = object(command["envelope"]);
      if (envelope === undefined) uncertain = true;
      else { text(envelope["workItemId"], workItems); visit(envelope); }
    } else if (kind === "acceptedPlanMaterialization") visit(object(command["planVersion"])?.["content"]);
    else if (kind === "humanTaskTakeoverAnswer") { /* The answer itself has no source checkout; its addressed handover is journaled separately. */ }
    else if (kind === undefined || kind === "humanProjectDecision" || kind === "humanTaskRetry" || kind === "humanOperatorRetry") {
      const decision = object(command["decision"]);
      if (decision === undefined || typeof decision["kind"] !== "string" ||
          !(decisionKinds.has(decision["kind"]) || kind === "humanTaskRetry" && decision["kind"] === "taskRetry" ||
            kind === "humanOperatorRetry" && decision["kind"] === "operatorRetry")) uncertain = true;
      else visit(decision);
      if (kind === "humanTaskRetry" || kind === "humanOperatorRetry") text(decision?.["workItemId"], workItems);
      if (command["replaces"] !== undefined) visit(command["replaces"]);
      if (command["operatorAction"] !== undefined) visit(command["operatorAction"]);
    } else uncertain = true;
  }
  for (const id of requestIds) {
    const matches = requests.filter(request => request.requestId === id);
    if (matches.length === 0) uncertain = true;
    for (const match of matches) for (const taskId of match.workItemIds) text(taskId, workItems);
  }
  return { protectedWorkItemIds: [...workItems], protectedSharedCheckoutIds: [...shared],
    protectedCandidateIds: [...candidates], protectAll: uncertain };
}

export interface TaskCheckoutEligibilityInput {
  readonly checkouts: readonly ProjectGitTaskCheckout[];
  readonly tasks: readonly WorkItemState[];
  /** Latest pending sources plus the consumed ancestors they still reference. */
  readonly attention: readonly ManagerAttentionState[];
  /** Immutable command provenance; consumed receipt ancestors can still name saved Task custody. */
  readonly receipts?: readonly Pick<ManagerCommandReceipt, "receiptId" | "projectId" | "action" | "workItemId">[];
  readonly cutoffISO: string;
  readonly protectedWorkItemIds?: readonly string[];
  readonly protectedSharedCheckoutIds?: readonly string[];
  readonly protectedCandidateIds?: readonly string[];
  readonly protectAll?: boolean;
  /** Native candidate ownership, never inferred from a candidate ID or branch spelling. */
  readonly candidates?: readonly { readonly candidateId: string; readonly workItemId: string }[];
}

/** Return original physical groups only when every real member is closed, old enough and no longer referenced. */
export function candidateTaskCheckouts(input: TaskCheckoutEligibilityInput): readonly ProjectGitTaskCheckout[] {
  const cutoff = Date.parse(input.cutoffISO);
  if (input.protectAll || !Number.isFinite(cutoff)) return [];
  const tasks = new Map<string, WorkItemState>();
  for (const task of input.tasks) {
    // Conflicting snapshots are not an authoritative lifecycle observation.
    if (tasks.has(task.id)) return [];
    tasks.set(task.id, task);
  }
  const protectedTasks = new Set<string>();
  const protectedShared = new Set(input.protectedSharedCheckoutIds ?? []);
  const candidates = new Map<string, Set<string>>();
  const sources = new Map<string, ManagerAttentionState>();
  const receipts = new Map<string, NonNullable<TaskCheckoutEligibilityInput["receipts"]>[number][]>();
  const workspaceCounts = new Map<string, number>();
  let uncertain = false;
  for (const checkout of input.checkouts) workspaceCounts.set(checkout.workspaceId, (workspaceCounts.get(checkout.workspaceId) ?? 0) + 1);
  for (const candidate of input.candidates ?? []) {
    const owners = candidates.get(candidate.candidateId) ?? new Set<string>();
    owners.add(candidate.workItemId); candidates.set(candidate.candidateId, owners);
  }
  for (const receipt of input.receipts ?? []) {
    const matches = receipts.get(receipt.receiptId) ?? [];
    matches.push(receipt); receipts.set(receipt.receiptId, matches);
  }
  for (const source of input.attention) {
    const previous = sources.get(source.sourceId);
    if (previous === undefined || previous.version < source.version) sources.set(source.sourceId, source);
    else if (previous.version === source.version &&
        (previous.status !== source.status || previous.projectId !== source.projectId || previous.sourceKind !== source.sourceKind)) uncertain = true;
  }

  const protectTask = (id: string): void => {
    if (!tasks.has(id)) uncertain = true;
    protectedTasks.add(id);
  };
  const protectCandidate = (id: string): void => {
    const owners = candidates.get(id);
    if (owners?.size !== 1) { uncertain = true; return; }
    protectTask(owners.values().next().value!);
  };
  const protectRequest = (id: string | undefined): boolean => {
    if (id === undefined) return false;
    const known = input.checkouts.some(checkout => checkout.sharedCheckoutIds.includes(id));
    if (known) protectedShared.add(id);
    return known;
  };

  for (const id of input.protectedWorkItemIds ?? []) protectTask(id);
  for (const id of input.protectedCandidateIds ?? []) protectCandidate(id);
  for (const task of input.tasks) {
    if (task.lifecycle === "CLOSED") continue;
    protectTask(task.id);
    const git = task.executionContract?.git;
    if (git?.sharedCheckout !== undefined) protectedShared.add(git.sharedCheckout);
    for (const link of task.links) {
      if (link.kind === "depends_on" && link.sourceId === task.id) protectTask(link.targetId);
      if (link.kind === "blocks" && link.targetId === task.id) protectTask(link.sourceId);
    }
    if (git?.baseCandidate !== undefined) protectCandidate(git.baseCandidate.candidateId);
    for (const source of git?.sourceCandidates ?? []) protectCandidate(source.candidateId);
    const review = task.executionContract?.reviewTask;
    if (review?.kind === "consolidatedReview") protectTask(review.subjectWorkItemId);
    else if (review !== undefined) {
      protectTask(review.reviewWorkItemId);
      if (review.kind === "focusedRecheck") protectTask(review.fixWorkItemId);
    }
  }

  const queued = [...sources.values()].filter(source => source.status === "pending");
  const taskReceiptActions = new Set<ManagerCommandReceipt["action"]>(["createTask", "update", "assign", "start", "handover", "block",
    "clearBlock", "requestTakeover", "link", "requestChanges", "reopen", "cancel", "close", "consultantResponse", "outputPromote"]);
  const nonTaskReceiptActions = new Set<ManagerCommandReceipt["action"]>(["requirementCreate", "requirementRevise", "requirementPropose",
    "requirementWithdraw", "planPropose", "planRevise", "planMaterialize", "consultationStart", "planningStudioStart", "humanDecision", "humanQuestion", "memoryWrite"]);
  const visited = new Set<string>();
  const scopedSources = new Set<string>();
  const sourceParents = new Map<string, Set<string>>();
  const follow = (id: string, parent: string): void => {
    const parents = sourceParents.get(id) ?? new Set<string>();
    parents.add(parent); sourceParents.set(id, parents);
    if (visited.has(id)) return;
    const source = sources.get(id);
    if (source === undefined) uncertain = true;
    else queued.push(source);
  };
  for (let index = 0; index < queued.length; index++) {
    const source = queued[index]!;
    if (visited.has(source.sourceId)) continue;
    visited.add(source.sourceId);
    let scoped = false;
    const ownTask = (id: string | undefined): void => {
      if (id !== undefined) { protectTask(id); scoped = true; }
    };
    ownTask(source.consultantUpdate?.workItemId);
    ownTask(source.consultantResponseFailure?.workItemId);
    ownTask(source.workActivationFailure?.workItemId);
    ownTask(source.automaticRecovery?.workItemId);
    ownTask(source.agentMerge?.workItemId);
    for (const id of source.agentMerge?.sourceWorkItemIds ?? []) ownTask(id);
    for (const candidate of source.agentMerge?.sources ?? []) { protectCandidate(candidate.candidateId); scoped = true; }
    if (source.sourceKind === "commandReceipt") {
      const matches = receipts.get(source.sourceId), receipt = matches?.[0];
      if (matches?.length !== 1 || receipt === undefined || receipt.projectId !== source.projectId) uncertain = true;
      else if (taskReceiptActions.has(receipt.action) || tasks.has(receipt.workItemId)) ownTask(receipt.workItemId);
      else if (nonTaskReceiptActions.has(receipt.action)) scoped = true;
      else uncertain = true;
    }
    const request = source.requestSettlement;
    if (request !== undefined) {
      const members = [...request.completedWorkItemIds, ...request.cancelledWorkItemIds, ...request.otherWorkItemIds];
      for (const id of members) ownTask(id);
      const byId = protectRequest(request.requestId), byMessage = protectRequest(request.sourceMessageId);
      if (members.length === 0 && !byId && !byMessage) uncertain = true;
      scoped = byId || byMessage || scoped;
      // A fix's outcome also refers to its original request. Resolve exact supplied metadata only.
      if (request.fixOf !== undefined) {
        const original = [...sources.values()].filter(value => value.requestSettlement?.requestId === request.fixOf ||
          value.requestSettlement?.sourceMessageId === request.fixOf || value.taskSettlement?.requestId === request.fixOf ||
          value.taskSettlement?.sourceMessageId === request.fixOf);
        if (!protectRequest(request.fixOf) && original.length === 0) uncertain = true;
        for (const value of original) follow(value.sourceId, source.sourceId);
      }
    }
    const settled = source.taskSettlement;
    if (settled !== undefined) {
      for (const id of settled.finishedWorkItemIds) ownTask(id);
      const byId = protectRequest(settled.requestId), byMessage = protectRequest(settled.sourceMessageId);
      if (settled.finishedWorkItemIds.length === 0 && !byId && !byMessage) uncertain = true;
      scoped = byId || byMessage || scoped;
    }
    // Conversation input carries no checkout grant. A later addressed
    // command names its exact Task and foreground reuse acquires physical custody.
    if (!scoped && ["humanMessage", "projectHandoff"].includes(source.sourceKind)) scoped = true;
    if (scoped) scopedSources.add(source.sourceId);
    const failure = source.managerTurnFailure;
    if (failure !== undefined) {
      follow(failure.sourceMessageId, source.sourceId);
      follow(failure.attentionSourceId, source.sourceId);
      scoped = true;
    }
    if (source.parentTurnSourceId !== undefined) { follow(source.parentTurnSourceId, source.sourceId); scoped = true; }
    // No text, request hash or display name can identify an unrecorded Task or source scope.
    if (!scoped) uncertain = true;
    if (source.sourceKind === "requestSettled" && request === undefined ||
        source.sourceKind === "taskSettled" && settled === undefined ||
        source.sourceKind === "managerTurnFailure" && failure === undefined) uncertain = true;
  }
  if (uncertain) return [];
  // A cycle of failure references without any typed Task/request scope is still unknown custody.
  const scoped = [...scopedSources];
  for (let index = 0; index < scoped.length; index++) for (const parent of sourceParents.get(scoped[index]!) ?? []) {
    if (!scopedSources.has(parent)) { scopedSources.add(parent); scoped.push(parent); }
  }
  if ([...visited].some(id => !scopedSources.has(id))) return [];

  // A feature may span several requests and physical leases. Retain all of
  // them until the last member settles, including one with no native lease yet.
  const settled = new Set<string>();
  for (const task of tasks.values()) {
    const resolution = task.resolutions.at(-1);
    if (task.lifecycle === "CLOSED" && !task.reconciliationRequired && !protectedTasks.has(task.id) &&
        resolution && Number.isSafeInteger(resolution.generation) && resolution.generation > 0 &&
        resolution.generation === task.resolutionGeneration && Date.parse(resolution.resolvedAt) <= cutoff) {
      settled.add(task.id);
    } else {
      const key = task.executionContract?.git?.sharedCheckout;
      if (isFeatureCheckout(key)) protectedShared.add(key);
    }
  }
  const eligible = input.checkouts.filter(checkout => {
    const members = checkout.workItemIds.filter(id => !id.startsWith("shared-checkout\0"));
    if (workspaceCounts.get(checkout.workspaceId) === 1 && members.length && members.every(id => settled.has(id))) return true;
    // Native aliases can survive an amended Task contract.
    for (const key of checkout.sharedCheckoutIds) if (isFeatureCheckout(key)) protectedShared.add(key);
    return false;
  });
  return eligible.filter(checkout => !checkout.sharedCheckoutIds.some(id => protectedShared.has(id)) &&
    checkout.workItemIds.every(id => {
      const key = tasks.get(id)?.executionContract?.git?.sharedCheckout;
      return key === undefined || !protectedShared.has(key);
    }));
}
