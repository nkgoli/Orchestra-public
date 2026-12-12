/** Task-scoped technical exchanges with exact participant/attempt checks. Project-local admission serialization prevents questions racing terminal submissions; escalation commits Manager attention before settling the exchange. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentBridgeService, ConsultantTaskService } from "../application/index.js";
import { TaskCollaborationService, sameEndpoint,
  type CollaborationScope, type CollaborationEndpoint } from "../application/index.js";
import type { AgentBridgeTaskPacket } from "../ports/index.js";
import type { TaskHelpers } from "../application/index.js";
import { createHash } from "node:crypto";

/** A distinct route so a slow analysis never holds a project's submission queue. */
export function registerTaskHelperRoutes(server: FastifyInstance, dependencies: {
  readonly helpers: TaskHelpers;
  readonly bridge: Pick<AgentBridgeService, "captureExecutionSession">;
  readonly tasks: Pick<ConsultantTaskService, "validate">;
  readonly timeoutMs: () => number;
  readonly active: (packet: AgentBridgeTaskPacket) => Promise<{ projectRevision: number; endpoint?: string } | undefined>;
}): void {
  server.post("/agent/v1/task/helpers", async (request, reply) => {
    if (request.orchestraAuth.method !== "agentAttempt") fail("ATTEMPT_REQUIRED");
    const body = object(request.body);
    const start = body["action"] === "start";
    if (!start && body["action"] !== "collect") fail("COMMAND_INVALID");
    keys(body, start ? ["action", "key", "questions"] : ["action", "key"]);
    const key = text(body["key"], 80);
    if (!/^[a-zA-Z0-9._-]+$/u.test(key)) fail("COMMAND_INVALID");
    const list = body["questions"];
    if (start && (!Array.isArray(list) || list.length < 1 || list.length > 3)) fail("COMMAND_INVALID");
    const questions = Array.isArray(list) ? list.map(q => text(q, 8192)) : [];
    if (new Set(questions.map(q => q.trim())).size !== questions.length) fail("COMMAND_INVALID");
    const { packet, revoked, assertCurrent } = dependencies.bridge.captureExecutionSession(request.orchestraAuth.subjectId);
    const bindingDigest = packet.helperBindingDigest;
    if (!bindingDigest) fail("OWNER_BINDING_REQUIRED");
    const validate = async () => {
      const state = await dependencies.tasks.validate(packet).catch(() => fail("TASK_STALE"));
      if (state.lifecycle !== "IN_PROGRESS") fail("TASK_STALE");
      const active = await dependencies.active(packet);
      if (!active) fail("OWNER_UNAVAILABLE");
      assertCurrent();
      return active;
    };
    const current = await validate();
    const closed = new AbortController();
    reply.raw.once("close", () => closed.abort());
    if (reply.raw.destroyed) fail("REQUEST_CLOSED");
    const result = await dependencies.helpers.request({
      ...current, key, bindingDigest, revoked, assertCurrent, collectSignal: closed.signal,
      projectId: packet.task.scope.projectId, ownerId: packet.agentId, workItemId: packet.task.workItemId,
      attemptId: packet.attemptId, timeoutMs: dependencies.timeoutMs(),
      ...(start ? { start: { questions, digest: createHash("sha256").update(JSON.stringify(questions)).digest("hex") } } : {}),
    });
    if (!start) await validate();
    return reply.send(result);
  });
}

/** Authenticated Task tools only; no public addressing, scheduling or wake endpoint. */
export function registerTaskCollaborationRoutes(server: FastifyInstance, dependencies: {
  readonly collaboration: TaskCollaborationService;
  readonly bridge: Pick<AgentBridgeService, "executionTask" | "collaborationPeer" | "update">;
  readonly tasks: Pick<ConsultantTaskService, "validate">;
  readonly isActive: (projectId: string) => Promise<boolean>;
}): void {
  const { collaboration, bridge, tasks } = dependencies;
  const admissions = new Map<string, Promise<void>>();
  const releaseRequest = new WeakMap<FastifyRequest, () => void>();
  // Serialize question admission with terminal submission. Otherwise a question
  // could slip between the recipient's final inbox check and its Jira submission.
  server.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url ?? "";
    const submission = path === "/agent/v1/updates" && (request.body as { kind?: string })?.kind === "submission";
    if (request.orchestraAuth.method !== "agentAttempt" ||
      (!submission && !path.startsWith("/agent/v1/technical-collaboration/"))) return;
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    if (packet.task.executionContract?.deliberation?.technicalCollaboration !== true) return;
    const projectId = packet.task.scope.projectId;
    const previous = admissions.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    admissions.set(projectId, tail);
    await previous;

    /** Release the project admission queue on response/close and remove only this request’s still-current tail. */
    const finish = () => { release(); releaseRequest.delete(request);
      if (admissions.get(projectId) === tail) admissions.delete(projectId); };
    releaseRequest.set(request, finish);
    reply.raw.once("close", finish);
    if (reply.raw.destroyed) { finish(); fail("REQUEST_CLOSED"); }
  });
  server.addHook("onResponse", async (request) => { releaseRequest.get(request)?.(); });

  /** Revalidate an active Task, assignment generation and explicit collaboration participant grant before exposing its session. */
  const scopeFor = async (packet: AgentBridgeTaskPacket): Promise<CollaborationScope> => {
    if (!await dependencies.isActive(packet.task.scope.projectId)) fail("PROJECT_PAUSED");
    const state = await tasks.validate(packet).catch(() => fail("TASK_STALE"));
    const contract = state.executionContract?.deliberation;
    if (state.lifecycle !== "IN_PROGRESS" || state.projectId !== packet.task.scope.projectId ||
        state.tenantId !== packet.task.scope.tenantId || state.id !== packet.task.workItemId ||
        state.assignmentGeneration !== packet.task.assignmentGeneration ||
        contract?.technicalCollaboration !== true ||
        !contract.participantAgentIds.includes(packet.agentId)) fail("NOT_AUTHORIZED");
    return { tenantId: state.tenantId, projectId: state.projectId, contract,
      endpoint: { agentId: packet.agentId, workItemId: state.id, attemptId: packet.attemptId,
        assignmentGeneration: state.assignmentGeneration } };
  };

  /** Resolve a different admitted participant’s current execution and require the same collaboration contract. */
  const peer = async (scope: CollaborationScope, agentId: string): Promise<CollaborationScope> => {
    if (!scope.contract.participantAgentIds.includes(agentId) || agentId === scope.endpoint.agentId) fail("RECIPIENT_FORBIDDEN");
    const packet = bridge.collaborationPeer(scope.projectId, agentId);
    if (!packet) fail("RECIPIENT_UNAVAILABLE");
    const target = await scopeFor(packet);
    if (JSON.stringify(scope.contract) !== JSON.stringify(target.contract)) fail("CONTRACT_MISMATCH");
    return target;
  };

  /** Reject replies targeting a replaced attempt or assignment even when the participant identity is unchanged. */
  const liveEndpoint = async (scope: CollaborationScope, endpoint: CollaborationEndpoint) => {
    const target = await peer(scope, endpoint.agentId);
    if (!sameEndpoint(endpoint, target.endpoint)) fail("RECIPIENT_STALE");
  };
  // Server-side gate prevents bypassing the MCP completion preflight.
  server.addHook("preHandler", async (request) => {
    if (request.routeOptions.url !== "/agent/v1/updates" || request.orchestraAuth.method !== "agentAttempt") return;
    const body = request.body as { kind?: string } | undefined;
    if (body?.kind !== "submission") return;
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    if (packet.task.executionContract?.deliberation?.technicalCollaboration !== true) return;
    const inbox = await collaboration.inbox(await scopeFor(packet));
    if (inbox.pendingCount > 0) fail("PENDING_ACTION");
  });
  for (const operation of ["ask", "answer", "inbox", "acknowledge", "escalate"] as const) {
    server.post(`/agent/v1/technical-collaboration/${operation}`, async (request, reply) => {
      if (request.orchestraAuth.method !== "agentAttempt") {
        throw Object.assign(new Error("TECHNICAL_COLLABORATION_ATTEMPT_REQUIRED"), {
          statusCode: 403, orchestraReasonCode: "TECHNICAL_COLLABORATION_ATTEMPT_REQUIRED",
        });
      }
      const packet = bridge.executionTask(request.orchestraAuth.subjectId);
      // Tool checkpoints are a cheap no-op on legacy/nonparticipating Tasks.
      if (operation === "inbox" && packet.task.executionContract?.deliberation?.technicalCollaboration !== true) {
        return reply.send({ items: [], pendingCount: 0, guidance: "No technical collaboration grant on this Task." });
      }
      const scope = await scopeFor(packet);
      const body = object(request.body);
      if (operation === "inbox") {
        keys(body, []);
        return reply.send(await collaboration.inbox(scope));
      }
      const idempotencyKey = text(body["idempotencyKey"], 128);
      if (operation === "ask") {
        keys(body, ["toAgentId", "sequence", "question", "idempotencyKey"]);
        const target = await peer(scope, text(body["toAgentId"], 512));
        return reply.code(201).send(await collaboration.ask(scope, {
          to: target.endpoint, sequence: body["sequence"] as number,
          question: text(body["question"], 4096), idempotencyKey,
        }));
      }
      const id = text(body["id"], 256);
      if (operation === "answer") {
        keys(body, ["id", "answer", "idempotencyKey"]);
        const record = await collaboration.read(scope, id);
        if (!sameEndpoint(record.to, scope.endpoint)) fail("RECIPIENT_FORBIDDEN");
        if (record.status === "pending") await liveEndpoint(scope, record.from);
        return reply.send(await collaboration.answer(scope, {
          id, answer: text(body["answer"], 4096), idempotencyKey,
        }));
      }
      if (operation === "acknowledge") {
        keys(body, ["id", "idempotencyKey"]);
        return reply.send(await collaboration.acknowledge(scope, { id, idempotencyKey }));
      }
      keys(body, ["id", "reason", "idempotencyKey"]);
      const reason = text(body["reason"], 64);
      if (!["requirements_changed", "ownership_changed", "disagreement", "unanswered", "recipient_unavailable"].includes(reason)) fail("ESCALATION_INVALID");
      const record = await collaboration.read(scope, id);
      if (record.status === "acknowledged") fail("ALREADY_SETTLED");
      if (record.status === "escalated") return reply.send(record);
      // Commit attention first. A lost response may repeat this exact typed update;
      // its existing idempotency path prevents loss before the thread is settled.
      const receipt = await bridge.update(request.orchestraAuth.subjectId, {
        kind: "question", summary: `@agent Technical collaboration needs a decision (${reason.replaceAll("_", " ")}). Review the linked Task exchange and clarify the authorized contract or choose recovery.`,
        idempotencyKey: `technical-escalation:${id}`, artifactRefs: [], checkRefs: [],
        evidenceRefs: [id], risks: [],
      });
      return reply.send(await collaboration.escalate(scope, {
        id, reason, managerReceipt: receipt.eventRef, idempotencyKey,
      }));
    });
  }
}

/** Require an object collaboration command before checking operation-specific fields. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("COMMAND_INVALID");
  return value as Record<string, unknown>;
}

/** Require exactly the fields belonging to the selected exchange operation. */
function keys(value: Record<string, unknown>, expected: readonly string[]): void {
  if (Object.keys(value).length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) fail("COMMAND_INVALID");
}

/** Reject blank or oversized exchange text while preserving the authored nonblank value. */
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail("COMMAND_INVALID");
  return value;
}

/** Return a typed collaboration conflict so the invoking agent receives the actual rejected condition. */
function fail(reason: string): never {
  const code = `TECHNICAL_COLLABORATION_${reason}`;
  throw Object.assign(new Error(code), { statusCode: 409, orchestraReasonCode: code });
}
