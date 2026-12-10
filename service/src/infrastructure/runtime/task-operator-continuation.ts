/** Admit one exact human retry against retained terminal custody without changing earlier outcomes or execution-entry evidence. */
import { isDeepStrictEqual } from "node:util";
import type { ManagedWorkExecutorPort, TaskRuntimeRecoveryRecord } from "../../ports/index.js";
import { assertOperatorMetadata, operatorAuthorityDigest, operatorObject } from "./operator-continuation-record.js";

export interface TaskOperatorSnapshot {
  readonly record: TaskRuntimeRecoveryRecord;
  readonly packetSha256: string;
  readonly manifest: unknown;
  readonly manifestSha256: string;
}

/** Require a selected earlier terminal attempt and exact current Task, command, activation and packet identities. */
export function assertTaskOperatorContinuation(snapshot: TaskOperatorSnapshot | undefined,
  input: Parameters<NonNullable<ManagedWorkExecutorPort["prepareRetry"]>>[0]): readonly string[] {
  const command = input.operatorRetry, state = input.workItem;
  const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
  if (!snapshot || !command || owner?.kind !== "agent" || state.lifecycle !== "IN_PROGRESS" ||
      state.waitKind !== "NONE" || state.reconciliationRequired || !state.planTask || !state.executionContract ||
      state.executionContract.remoteExecution || !input.executionStarted) throw new Error("TASK_OPERATOR_CONTINUATION_NOT_ADMITTED");
  const record = operatorObject(snapshot.manifest, ["schemaVersion", "authorizationRef", "authorizedAt", "policy", "outcome",
    "projectId", "projectRevision", "workItemId", "workItemVersion", "assignmentGeneration", "nextAssignmentGeneration",
    "ownerAgentId", "taskStateDigest", "executionContractDigest", "activationObservationDigest", "commandId", "clientRef", "retained", "reservedAttempts"]);
  assertOperatorMetadata(record);
  if (record["schemaVersion"] !== "orchestra.task-operator-continuation.v1" ||
      record["projectId"] !== input.projectId || record["projectRevision"] !== command.projectRevision ||
      record["workItemId"] !== state.id || record["workItemVersion"] !== state.version ||
      record["assignmentGeneration"] !== state.assignmentGeneration || record["nextAssignmentGeneration"] !== state.assignmentGeneration + 1 ||
      record["ownerAgentId"] !== owner.id || record["taskStateDigest"] !== operatorAuthorityDigest(state) ||
      record["executionContractDigest"] !== operatorAuthorityDigest(state.executionContract) ||
      record["activationObservationDigest"] !== command.activationObservationDigest ||
      record["commandId"] !== command.commandId || record["clientRef"] !== command.clientRef) {
    throw new Error("TASK_OPERATOR_CONTINUATION_AUTHORITY_CHANGED");
  }
  const retained = operatorObject(record["retained"], ["attemptId", "assignmentGeneration", "fence", "packetSha256"]);
  const packet = snapshot.record;
  if (!["terminal", "failed"].includes(packet.phase) || packet.projectId !== input.projectId || packet.workItemId !== state.id ||
      packet.assignment.agentId !== owner.id || packet.prepared.task.assignmentGeneration === undefined ||
      packet.prepared.task.assignmentGeneration >= state.assignmentGeneration ||
      retained["attemptId"] !== packet.assignment.attemptId || retained["assignmentGeneration"] !== packet.prepared.task.assignmentGeneration ||
      retained["fence"] !== packet.assignment.fence || retained["packetSha256"] !== snapshot.packetSha256) {
    throw new Error("TASK_OPERATOR_CONTINUATION_PACKET_CHANGED");
  }
  const selected = record["reservedAttempts"];
  if (!Array.isArray(selected) || selected.length === 0 || selected.length > 8) throw new Error("OPERATOR_CONTINUATION_INVALID");
  const attempts = new Set<string>();
  for (const value of selected) {
    const reservation = operatorObject(value, ["attemptId", "assignmentGeneration", "nativeCustody"]);
    const attempt = reservation["attemptId"];
    if (typeof attempt !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(attempt) ||
        attempt === packet.assignment.attemptId || attempts.has(attempt) ||
        reservation["assignmentGeneration"] !== state.assignmentGeneration || reservation["nativeCustody"] !== "absent") {
      throw new Error("OPERATOR_CONTINUATION_INVALID");
    }
    attempts.add(attempt);
  }
  return [...attempts];
}

/** A stop cannot authorize changed packet or operator bytes; structured records are checked as well. */
export function assertSameTaskOperatorSnapshot(before: TaskOperatorSnapshot, after: TaskOperatorSnapshot | undefined): void {
  if (!after || before.packetSha256 !== after.packetSha256 || before.manifestSha256 !== after.manifestSha256 ||
      !isDeepStrictEqual(before.record, after.record)) throw new Error("TASK_OPERATOR_CONTINUATION_PACKET_CHANGED");
}
