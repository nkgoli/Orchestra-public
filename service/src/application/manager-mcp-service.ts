/** Orders project Manager commands and journals mutations before execution. Stable request identity survives interrupted responses independently of the Manager's final prose. */
import { agentSessionIdentity, canonicalize, nonIntegerPath, type AgentTaskBinding, type CanonicalValue, type JsonObject } from "../domain/index.js";
import type { ManagerCommandAuthority, ManagerCommandRuntimeRequest, ManagerCommandTrace, ManagerGitUpstreamAuthority } from "./manager-context-bridge-service.js";
import type { ManagerContextBridgeTurn, OperationalDiagnosticEvent } from "../ports/index.js";
import type { ManagerHierarchyCommandJournalService } from "./manager-hierarchy-command-journal-service.js";
import { MANAGER_MCP_COMMANDS, assertManagerSessionCommand, isManagerMcpRead, managerToolFailure, managerToolObject, managerToolText,
  type ManagerMcpCommand } from "./manager-mcp-commands.js";

/**
 * The journal identity of one Agent command. ADR-393: a forward also names the human message it forwards, so a request ID reused
 * for another message forwards that message; the same message and request ID still replay one result.
 */
function managerCommandIdentity(tenantId: string, projectId: string, managerId: string, human: boolean, requestId: unknown,
  forwarded: unknown): readonly unknown[] {
  return [tenantId, projectId, managerId, ...(human ? ["human"] : []), requestId, ...(forwarded === undefined ? [] : [forwarded])];
}

/** Injects durable command journaling, stable hashing and the authority-aware command executor. */
export interface ManagerMcpDependencies {
  readonly journal: ManagerHierarchyCommandJournalService;
  readonly digest: (value: string) => string;
  readonly execute: (authority: ManagerGitUpstreamAuthority, turn: ManagerContextBridgeTurn,
    command: ManagerMcpCommand, args: Record<string, unknown>, sourceId: string) => Promise<JsonObject>;
}

/** Only first writes to different planning aggregates may share a turn's
 * execution window. Every later mutation must wait for all three outcomes,
 * including a slow failure or a replay of the same journal coordinate. */
interface MutationGroup {
  readonly before: Promise<void>;
  readonly settled: Promise<void>;
  readonly turnId: string | undefined;
  readonly commands: readonly ManagerMcpCommand[];
  readonly sources: readonly string[];
}

function initialWrite(command: ManagerMcpCommand, args: Record<string, unknown>): boolean {
  return command === "plan_edit" ? args.expectedVersion === 0
    : (command === "diagram_write" || command === "design_write") && args.expectedRevision === 0;
}

/** Each mutation is durable before execution and independent of the final prose reply. */
export class ManagerMcpService {
  readonly #runs = new Map<string, MutationGroup>();
  /** Retains the command journal and executor while keeping in-flight serialization local to this service. */
  constructor(private readonly dependencies: ManagerMcpDependencies) {}

  /** Canonicalizes arguments, serializes by project, replays committed results and persists definite command rejections. */
  async command(authority: ManagerCommandAuthority, turn: ManagerContextBridgeTurn, command: ManagerMcpCommand, value: unknown,
    runtimeRequest?: ManagerCommandRuntimeRequest, trace?: ManagerCommandTrace): Promise<JsonObject> {
    const startedAt = traceTime(trace);
    let traceSourceId: string | undefined;
    const record = (event: Pick<OperationalDiagnosticEvent, "code" | "outcome" | "severity" | "reasonCode" | "statusCode" | "counters">) => {
      try {
        const finishedAt = traceTime(trace);
        trace?.record({ subsystem: "toolGateway", stage: command, projectId: authority.projectId,
          attemptId: authority.attemptId, correlationId: authority.correlationId,
          ...(traceSourceId === undefined ? {} : { causationId: traceSourceId }),
          ...(startedAt === undefined || finishedAt === undefined ? {} : { durationMs: Math.min(86_400_000, Math.max(0, finishedAt - startedAt)) }), ...event });
      } catch { /* Observability never participates in command admission or execution. */ }
    };
    const completed = (result: JsonObject, replayed = false): JsonObject => {
      const rejected = result["status"] === "rejected";
      const unknown = result["status"] === "unknown";
      record({ severity: unknown ? "error" : rejected ? "warning" : "info",
        code: unknown ? "MANAGER_MCP_CALL_FAILED" : rejected ? "MANAGER_MCP_CALL_REJECTED" : "MANAGER_MCP_CALL_COMPLETED",
        outcome: unknown ? "failed" : rejected ? "refused" : "succeeded", counters: { replayed: replayed ? 1 : 0, resultKnown: unknown ? 0 : 1 },
        ...(rejected || unknown ? { reasonCode: traceReason(result["code"]), statusCode: traceStatus(result["statusCode"], unknown ? 500 : 400) } : {}) });
      return result;
    };
    try {
      assertManagerSessionCommand(command, authority.sessionKind);
      const envelope = managerToolObject(value);
      const requestId = managerToolText(envelope.requestId, "request_id", 128);
      const raw = managerToolObject(envelope.arguments);
      if (command === "forward_to_project") {
        if (Object.keys(raw).some(key => key !== "summary" && key !== "messageId")) throw managerToolFailure("MANAGER_TOOL_ARGUMENTS_INVALID");
        if (raw["summary"] !== undefined) managerToolText(raw["summary"], "summary", 4096);
        if (raw["messageId"] !== undefined) managerToolText(raw["messageId"], "message_id", 128);
      }
      // P10DESIGN-08: arguments are hashed as whole numbers only. A fraction is refused here, before anything is journaled, naming where it is.
      const fraction = nonIntegerPath(raw);
      if (fraction !== undefined) {
        return completed({ status: "rejected", code: "MANAGER_TOOL_NUMBER_INVALID", statusCode: 400,
          instruction: `${fraction}: a whole number. Round it, or write a value with a fraction as text where the tool takes text.` });
      }
      const args = JSON.parse(canonicalize(raw as CanonicalValue)) as Record<string, unknown>;
      const sourceIdentity = managerCommandIdentity(authority.tenantId, authority.projectId, authority.actorId, authority.sessionKind === "human",
        requestId, command === "forward_to_project" ? raw["messageId"] ?? turn.sourceMessageId : undefined);
      const sourceId = `manager-mcp:${this.dependencies.digest(JSON.stringify(sourceIdentity))}`;
      // Only the existing opaque journal coordinate travels to diagnostics, never the authored request identity.
      if (/^manager-mcp:[a-f0-9]{64}$/u.test(sourceId)) traceSourceId = sourceId;
      record({ severity: "info", code: "MANAGER_MCP_CALL_ADMITTED", outcome: "started" });
      // Reads and human forwarding must remain available while a project command runs.
      if (isManagerMcpRead(command)) {
        record({ severity: "info", code: "MANAGER_MCP_CALL_STARTED", outcome: "started" });
        await authority.validate();
        return completed(await this.dependencies.execute(authority, turn, command, args, sourceId));
      }
      const lane = authority.sessionKind === "human" ? `${authority.projectId}\0human` : authority.projectId;
      const previous = this.#runs.get(lane);
      const turnId = authority.sessionKind !== "human" && initialWrite(command, args) ? authority.turnId : undefined;
      const peers = turnId && previous?.turnId === turnId && !previous.commands.includes(command) &&
        !previous.sources.includes(sourceId) ? previous : undefined;
      if (previous && !peers) record({ severity: "info", code: "MANAGER_MCP_CALL_QUEUED", outcome: "started" });
      const before = peers?.before ?? previous?.settled ?? Promise.resolve();
      const run = before.then(async () => {
        record({ severity: "info", code: "MANAGER_MCP_CALL_STARTED", outcome: "started" });
        await authority.validate();
        const journalAuthority = { tenantId: authority.tenantId, projectId: authority.projectId,
          actor: { kind: "agent" as const, id: authority.actorId, agentAttemptId: authority.attemptId, executorId: "executor:manager-mcp" },
          correlationId: authority.correlationId, classification: authority.classification };
        /** Replay retains the original source message and admitted attachments rather than borrowing context from a later turn. */
        const prior = await this.dependencies.journal.load(authority.tenantId, sourceId);
        const sourceMessageId = prior?.command["sourceMessageId"] ?? turn.sourceMessageId;
        const inputAttachments = prior?.command["inputAttachments"] ?? JSON.parse(JSON.stringify(turn.inputAttachments));
        // A steered message belongs to the turn that admitted it. A later recovery turn must retain that proof.
        const originalTurnAttemptId = prior === undefined ? turn.attemptId
          : typeof prior.command["originalTurnAttemptId"] === "string" ? prior.command["originalTurnAttemptId"] : undefined;
        // A replay must never manufacture new proof for an old unobserved request or replace its exact bytes/binding.
        const originalProof = prior === undefined ? runtimeRequest : prior.command["runtimeRequest"];
        const originalRequestId = prior === undefined ? envelope.requestId : prior.command["runtimeRequestId"];
        const accepted = await this.dependencies.journal.accept({ commandId: sourceId, sourceMessageId: sourceId,
          commandFingerprint: this.dependencies.digest(JSON.stringify([command, args])),
          command: { commandKind: "managerMcp", command, arguments: args as JsonObject, requestId,
            managerId: authority.actorId, sourceMessageId, inputAttachments,
            ...(originalTurnAttemptId === undefined ? {} : { originalTurnAttemptId }),
            ...(authority.sessionKind === "human" ? { sessionKind: "human" } : {}),
            ...(originalProof === undefined ? {} : { runtimeRequest: JSON.parse(JSON.stringify(originalProof)), runtimeRequestId: originalRequestId as string }) },
        }, journalAuthority);
        record({ severity: "info", code: "MANAGER_MCP_COMMAND_JOURNALED", outcome: "succeeded",
          counters: { replayed: accepted.result === undefined ? 0 : 1 } });
        /** A completed journal entry is the command result; do not invoke its effects again. */
        if (accepted.result !== undefined) return completed(structuredClone(accepted.result), true);
        // Correction preflight can outlast the initiating turn. The durable command keeps
        // its original actor, while the project binding and Task fences still apply.
        const executionAuthority = command === "request_changes" && authority.validateAcceptedCorrection !== undefined
          ? { ...authority, validate: authority.validateAcceptedCorrection } : authority;
        if (executionAuthority === authority) await authority.validate();
        let result: JsonObject;
        try {
          if (executionAuthority !== authority) await executionAuthority.validate();
          result = await this.dependencies.execute(executionAuthority, { ...turn, sourceMessageId: String(sourceMessageId),
            attemptId: originalTurnAttemptId ?? turn.attemptId,
            inputAttachments: inputAttachments as ManagerContextBridgeTurn["inputAttachments"] }, command, args, sourceId);
        }
        catch (error) {
          const failure = error as { statusCode?: number; orchestraReasonCode?: string; orchestraInstruction?: string; taskRef?: string };
          /** Persist only typed client-side rejections. Server or unclassified failures remain unresolved for recovery of their actual effects. */
          if (failure.orchestraReasonCode === undefined || failure.statusCode === undefined || failure.statusCode >= 500) throw error;
          result = { status: "rejected", code: failure.orchestraReasonCode, statusCode: failure.statusCode,
            ...(failure.taskRef === undefined ? {} : { taskRef: failure.taskRef }),
            ...(failure.orchestraInstruction === undefined ? {} : { instruction: failure.orchestraInstruction }) };
        }
        await this.dependencies.journal.complete(sourceId, journalAuthority, result);
        return completed(result);
      });
      // A failed write releases its place in the queue without hiding its error
      // from the caller. A fast sibling cannot release a still-running group.
      const own = run.then(() => undefined, () => undefined);
      const group: MutationGroup = {
        before, turnId, commands: [...(peers?.commands ?? []), command], sources: [...(peers?.sources ?? []), sourceId],
        settled: peers ? Promise.all([peers.settled, own]).then(() => undefined) : own,
      };
      this.#runs.set(lane, group);
      void group.settled.then(() => { if (this.#runs.get(lane) === group) this.#runs.delete(lane); });
      return await run;
    } catch (error) {
      const failure = error as { statusCode?: unknown; orchestraReasonCode?: unknown };
      const statusCode = traceStatus(failure?.statusCode, 500);
      record({ severity: statusCode < 500 ? "warning" : "error", code: statusCode < 500 ? "MANAGER_MCP_CALL_REJECTED" : "MANAGER_MCP_CALL_FAILED",
        outcome: statusCode < 500 ? "refused" : "failed", statusCode, reasonCode: traceReason(failure?.orchestraReasonCode) });
      throw error;
    }
  }

  /** Read exact completed Manager command evidence without resubmitting commands or resolving anonymous legacy receipts. */
  async runtimeRequests(binding: AgentTaskBinding): Promise<readonly ManagerCommandRuntimeRequest[]> {
    return ManagerMcpService.completedRuntimeRequests(this.dependencies, binding);
  }

  /** Startup proof needs only the durable journal and hash function, never a provisioned controller or executor. */
  static async completedRuntimeRequests(dependencies: Pick<ManagerMcpDependencies, "journal" | "digest">,
    binding: AgentTaskBinding): Promise<readonly ManagerCommandRuntimeRequest[]> {
    if (!binding.taskId.startsWith("manager:")) return [];
    /** The identities a completed command may have been journaled under; a forward kept before ADR-393 has no message in it. */
    const commandIds = (bound: AgentTaskBinding, managerId: string, human: boolean, name: string, command: Record<string, unknown>): readonly string[] => {
      const id = (forwarded: unknown) => `manager-mcp:${dependencies.digest(JSON.stringify(managerCommandIdentity(bound.tenantId, bound.projectId, managerId,
        human, command["requestId"], forwarded)))}`;
      if (name !== "forward_to_project") return [id(undefined)];
      const args = command["arguments"] as Record<string, unknown> | undefined;
      return [id(args?.["messageId"] ?? command["sourceMessageId"]), id(undefined)];
    };
    const records = await dependencies.journal.completed({ tenantId: binding.tenantId, projectId: binding.projectId });
    return records.flatMap(record => {
      const command = record.command;
      const proof = command["runtimeRequest"] as unknown as ManagerCommandRuntimeRequest | undefined;
      const name = command["command"];
      const requestId = command["runtimeRequestId"];
      const managerId = command["managerId"];
      const human = command["sessionKind"] === "human";
      if (record.status !== "completed" || !record.result || typeof record.result !== "object" || Array.isArray(record.result) ||
          record.projectId !== binding.projectId || command["commandKind"] !== "managerMcp" ||
          typeof name !== "string" || !(MANAGER_MCP_COMMANDS as readonly string[]).includes(name) || isManagerMcpRead(name) ||
          typeof requestId !== "string" || !requestId.trim() || requestId.length > 128 || requestId.includes("\0") ||
          requestId.trim() !== command["requestId"] || typeof managerId !== "string" ||
          !proof || proof.kind !== "managerCommand" || !proof.binding || Object.keys(proof.binding).length !== 5 ||
          Object.entries(binding).some(([key, value]) => proof.binding[key as keyof AgentTaskBinding] !== value) ||
          !/^[a-f0-9]{64}$/u.test(proof.requestDigest) || !/^[a-f0-9]{64}$/u.test(proof.requestIdentityHash) ||
          proof.requestIdentityHash !== dependencies.digest(JSON.stringify([proof.binding, "POST", `/agent/v1/manager/${name}`, requestId])) ||
          record.commandFingerprint !== dependencies.digest(JSON.stringify([name, command["arguments"]])) ||
          (human && name !== "forward_to_project") || (!human && name === "forward_to_project") ||
          !commandIds(binding, managerId, human, name, command).includes(record.commandId) ||
          record.sourceMessageId !== record.commandId || binding.taskId !== agentSessionIdentity(`manager:${managerId}`, human ? "human" : "project")) return [];
      return [structuredClone(proof)];
    });
  }
}

/** Diagnostic clocks are optional and cannot make otherwise valid commands fail. */
function traceTime(trace: ManagerCommandTrace | undefined): number | undefined {
  try { const value = trace?.now?.(); return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
  catch { return undefined; }
}

/** Preserve typed stable reasons only; raw exception messages never enter the operational trace. */
function traceReason(value: unknown): string {
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(value) ? value : "MANAGER_TOOL_COMMAND_FAILED";
}

/** Bound operational HTTP metadata independently of an unclassified thrown value. */
function traceStatus(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599 ? value : fallback;
}
