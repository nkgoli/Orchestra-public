/** Task-scoped technical exchanges with exact participant/attempt checks. Project-local admission serialization prevents questions racing terminal submissions; escalation commits Manager attention before settling the exchange. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentBridgeService, ConsultantTaskService } from "../application/index.js";
import { FeatureBoard, featureBoardGroup, TaskCollaborationService, sameEndpoint, creativeTaskGuidance,
  type CollaborationScope, type CollaborationEndpoint } from "../application/index.js";
import type { AgentBridgeTaskPacket, TaskHelperJob } from "../ports/index.js";
import { isOwnedPath, ownedPathsOverlap, MAX_OWNED_PATHS, subagentProfileId, type ProjectTeamRole } from "../domain/index.js";
import type { TaskHelpers } from "../application/index.js";
import { createHash, randomUUID } from "node:crypto";

/** Only exact source files can cross a provider boundary. Never grant a tree, credential file or Git metadata. */
function sourceFiles(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_OWNED_PATHS) fail("COMMAND_INVALID");
  return value.map(path => {
    if (!isOwnedPath(path) || path.endsWith("/") || /[\x00-\x1f<>|"?*]/u.test(path) ||
      path.split("/").some(part => part.startsWith(".") || /[ .]$/u.test(part) ||
        /^(?:node_modules|output|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part)) ||
      /(?:^|\/)(?:credentials|id_rsa|id_ed25519|secrets?)(?:\.|$)|\.(?:pem|key|pfx|p12)$/iu.test(path)) fail("HELPER_PATH_INVALID");
    return path;
  });
}

interface HelperProfile {
  readonly id: string;
  readonly name: string;
  readonly runtime?: string;
  readonly model?: string;
  readonly specialty?: ProjectTeamRole;
}

/** Both discovery and dispatch consult the issued Task and the team's current roles. */
function helperChoices(packet: AgentBridgeTaskPacket, available: readonly HelperProfile[]) {
  const owner = subagentProfileId(packet.agentId);
  const requested = packet.task.executionContract?.helperProfileIds;
  const profiles = available.flatMap<HelperProfile & { selection: "owner" | "requested" | "specialist" }>(profile => {
    if (profile.id === owner) return [{ ...profile, selection: "owner" }];
    if (requested?.includes(profile.id)) return [{ ...profile, selection: "requested" }];
    return profile.specialty ? [{ ...profile, selection: "specialist" }] : [];
  });
  return { owner, profiles: profiles.sort((a, b) => Number(b.id === owner) - Number(a.id === owner)) };
}

/** Earlier IDs form a DAG. Overlapping paths are reserved for isolated alternatives on exactly the same input set. */
function helperJobs(list: unknown, packet: AgentBridgeTaskPacket, choices: ReturnType<typeof helperChoices>, compare?: string): TaskHelperJob[] {
  const contract = packet.task.executionContract;
  if (!contract?.git || contract.remoteExecution || packet.task.managerTask?.remoteExecution ||
      contract.action !== "work" || contract.reviewTask || contract.deliberation || contract.research ||
      contract.artifactPolicy === "evidenceOnly") fail("HELPER_SCOPE_REQUIRED");
  if (!Array.isArray(list) || !list.length || list.length > 3) fail("COMMAND_INVALID");
  const prerequisites = new Map<string, Set<string>>();
  const writers = new Map<string, string>();
  const jobs = list.map(raw => {
    const job = object(raw);
    const fields = ["id", "mode", "instructions", "paths"];
    keys(job, [...fields, ...["profileId", "specialty", "context", "after"].filter(key => Object.hasOwn(job, key))]);
    const id = text(job["id"], 48);
    const profileId = Object.hasOwn(job, "profileId") ? text(job["profileId"], 512) : choices.owner;
    const profile = choices.profiles.find(choice => choice.id === profileId);
    if (!profile) fail("HELPER_PROFILE_UNAVAILABLE");
    if (Object.hasOwn(job, "specialty")) {
      if (profileId === choices.owner || !profile.specialty || profile.specialty !== job["specialty"])
        fail("HELPER_SPECIALTY_MISMATCH");
    } else if (profile.selection === "specialist") fail("HELPER_SPECIALTY_REQUIRED");
    const mode = job["mode"];
    if (!/^[a-zA-Z0-9_-]+$/u.test(id) || prerequisites.has(id) ||
      (mode !== "implement" && mode !== "investigate")) fail("COMMAND_INVALID");
    const after = Object.hasOwn(job, "after") ? job["after"] : [];
    if (!Array.isArray(after) || after.length > 2 || new Set(after).size !== after.length ||
      after.some(key => !prerequisites.has(key))) fail("HELPER_PREREQUISITE_INVALID");
    prerequisites.set(id, new Set(after.flatMap(key => [key, ...prerequisites.get(key)!])));
    const paths = sourceFiles(job["paths"]), context = sourceFiles(Object.hasOwn(job, "context") ? job["context"] : []);
    const files = [...paths, ...context].map(file => file.toLowerCase());
    if (!paths.length || files.length > MAX_OWNED_PATHS ||
      files.some((path, i) => files.slice(i + 1).some(other => ownedPathsOverlap(path, other)))) fail("HELPER_PATH_INVALID");
    if (mode === "implement") for (const path of paths) {
      if (contract.git!.ownedPaths && !contract.git!.ownedPaths.some(base => path === base || path.startsWith(base.replace(/\/$/u, "") + "/")))
        fail("HELPER_PATH_OUTSIDE_TASK");
      if (!compare && [...writers.keys()].some(other => ownedPathsOverlap(path.toLowerCase(), other.toLowerCase()))) fail("HELPER_PATH_OVERLAP");
      writers.set(path, id);
    }
    return { id, profileId, mode, ...(compare ? { compare } : {}), instructions: text(job["instructions"], 8192), paths, context, after } as TaskHelperJob;
  });
  if (compare) {
    const inputs = (job: TaskHelperJob) => JSON.stringify([job.paths.slice().sort(), job.context.slice().sort()]);
    if (jobs.length < 2 || jobs.some(job => job.mode !== "implement" || job.after.length ||
        inputs(job) !== inputs(jobs[0]!))) fail("HELPER_COMPARISON_INVALID");
  }
  for (const job of jobs) for (const path of job.mode === "implement" ? job.context : [...job.context, ...job.paths]) {
    for (const [file, writer] of writers) {
      if (ownedPathsOverlap(path.toLowerCase(), file.toLowerCase()) &&
          (path !== file || !prerequisites.get(job.id)?.has(writer))) fail("HELPER_PREREQUISITE_INVALID");
    }
  }
  return jobs;
}

/** A distinct route so a slow analysis never holds a project's submission queue. */
export function registerTaskHelperRoutes(server: FastifyInstance, dependencies: {
  readonly helpers: TaskHelpers;
  readonly bridge: Pick<AgentBridgeService, "captureExecutionSession">;
  readonly tasks: Pick<ConsultantTaskService, "validate">;
  readonly timeoutMs: () => number;
  readonly active: (packet: AgentBridgeTaskPacket, profileId?: string) => Promise<{ projectRevision: number; endpoint?: string;
    profiles?: readonly HelperProfile[] } | undefined>;
}): void {
  server.post("/agent/v1/task/helpers", async (request, reply) => {
    if (request.orchestraAuth.method !== "agentAttempt") fail("ATTEMPT_REQUIRED");
    const body = object(request.body);
    const { packet, revoked, assertCurrent, helperWorkspace } = dependencies.bridge.captureExecutionSession(request.orchestraAuth.subjectId);
    const bindingDigest = packet.helperBindingDigest;
    if (!bindingDigest) fail("OWNER_BINDING_REQUIRED");
    const validate = async (profileId?: string) => {
      const state = await dependencies.tasks.validate(packet).catch(() => fail("TASK_STALE"));
      if (state.lifecycle !== "IN_PROGRESS") fail("TASK_STALE");
      const active = await dependencies.active(packet, profileId);
      if (!active) fail("OWNER_UNAVAILABLE");
      assertCurrent();
      return active;
    };
    const current = await validate();
    const choices = helperChoices(packet, dependencies.helpers.supportsProfiles && helperWorkspace ? current.profiles ?? [] : []);
    if (body["action"] === "profiles") {
      keys(body, ["action"]);
      return reply.send({ nativeFirst: true, defaultProfileId: choices.owner, profiles: choices.profiles });
    }
    const start = body["action"] === "start";
    if (!start && body["action"] !== "collect") fail("COMMAND_INVALID");
    const recruited = start && Object.hasOwn(body, "jobs");
    const hasFallback = Object.hasOwn(body, "nativeFallback");
    const compare = recruited && Object.hasOwn(body, "compare") ? text(body["compare"], 1024) : undefined;
    keys(body, start ? ["action", "key", recruited ? "jobs" : "questions", ...(compare ? ["compare"] : []), ...(hasFallback ? ["nativeFallback"] : [])] : ["action", "key"]);
    if (hasFallback && !["unavailable", "atCapacity", "unsupported"].includes(text(body["nativeFallback"], 20)))
      fail("HELPER_FALLBACK_INVALID");
    const key = text(body["key"], 80);
    if (!/^[a-zA-Z0-9._-]+$/u.test(key)) fail("COMMAND_INVALID");
    const list = body["questions"];
    if (start && !recruited && (!Array.isArray(list) || list.length < 1 || list.length > 3)) fail("COMMAND_INVALID");
    const questions = Array.isArray(list) ? list.map(q => text(q, 8192)) : [];
    if (new Set(questions.map(q => q.trim())).size !== questions.length) fail("COMMAND_INVALID");
    const jobs = recruited ? helperJobs(body["jobs"], packet, choices, compare) : undefined;
    const nativeFirst = !hasFallback && (!jobs || jobs.some(job => job.profileId === choices.owner));
    const closed = new AbortController();
    reply.raw.once("close", () => closed.abort());
    if (reply.raw.destroyed) fail("REQUEST_CLOSED");
    const result = await dependencies.helpers.request({
      projectRevision: current.projectRevision, ...(current.endpoint ? { endpoint: current.endpoint } : {}),
      key, bindingDigest, revoked, assertCurrent, collectSignal: closed.signal,
      projectId: packet.task.scope.projectId, ownerId: packet.agentId, workItemId: packet.task.workItemId,
      attemptId: packet.attemptId, timeoutMs: dependencies.timeoutMs(),
      ...(start ? { start: { questions, nativeFirst, digest: createHash("sha256").update(JSON.stringify(jobs ?? questions)).digest("hex"),
        ...(jobs && helperWorkspace ? { plan: { jobs, workspace: helperWorkspace, validate,
          creativeGuidance: creativeTaskGuidance(packet.task, [], true),
          ...(packet.task.engineering ? { engineering: packet.task.engineering } : {}) } } : {}) } } : {}),
    });
    if (!start) await validate();
    return reply.send(result);
  });
}

/** Authenticated Task tools only; no public addressing, scheduling or wake endpoint. */
export function registerTaskCollaborationRoutes(server: FastifyInstance, dependencies: {
  readonly collaboration: TaskCollaborationService;
  readonly bridge: Pick<AgentBridgeService, "executionTask" | "collaborationPeer" | "update" | "featureBoardSessions">;
  readonly tasks: Pick<ConsultantTaskService, "validate">;
  readonly isActive: (projectId: string) => Promise<boolean>;
}): void {
  const { collaboration, bridge, tasks } = dependencies;
  const board = new FeatureBoard(randomUUID);
  const boardPath = "/agent/v1/task/board";
  // Attach only an opaque signal to an already-authenticated response. Peer
  // content remains behind fresh authorization, even on unsteerable runtimes.
  server.addHook("onSend", async (request, reply, payload) => {
    if (request.orchestraAuth?.method === "agentAttempt" && reply.statusCode < 400) {
      const notice = board.notice(request.orchestraAuth.subjectId);
      if (notice) reply.header("x-orchestra-board-notice", notice);
    }
    return payload;
  });
  const admissions = new Map<string, Promise<void>>();
  const releaseRequest = new WeakMap<FastifyRequest, () => void>();
  // Serialize question admission with terminal submission. Otherwise a question
  // could slip between the recipient's final inbox check and its Jira submission.
  server.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url ?? "";
    const submission = path === "/agent/v1/updates" && (request.body as { kind?: string })?.kind === "submission";
    if (request.orchestraAuth.method !== "agentAttempt" ||
      (!submission && path !== boardPath && !path.startsWith("/agent/v1/technical-collaboration/"))) return;
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    const group = (path === boardPath || submission) && featureBoardGroup(packet.task);
    if (!group && packet.task.executionContract?.deliberation?.technicalCollaboration !== true) return;
    const projectId = group || packet.task.scope.projectId;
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

  server.post(boardPath, async (request, reply) => {
    if (request.orchestraAuth.method !== "agentAttempt") fail("ATTEMPT_REQUIRED");
    const subject = request.orchestraAuth.subjectId;
    const packet = bridge.executionTask(subject);
    if (!await dependencies.isActive(packet.task.scope.projectId)) fail("PROJECT_PAUSED");
    return reply.send(await board.execute(bridge.featureBoardSessions(subject),
      candidate => tasks.validate(candidate), object(request.body)));
  });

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
