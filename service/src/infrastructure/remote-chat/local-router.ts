/** FR-REMOTE-010: a paired project has only main-chat HTTP operations; the local service retains command authority and runtime ownership. */
import { parseCockpitProjection, type ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { parseChatImageChunk } from "@orchestra/schemas/wire/chat-images";
import { validateChatHistoryWindow, validateCommittedEntry } from "@orchestra/schemas/wire/semantics";
import { parseRemoteChatDelivery, parseRemoteChatSnapshot, parseRemoteChatHistory, type RemoteChatDelivery, type RemoteChatSnapshot } from "@orchestra/schemas/wire/remote-chat";
import { localChatOrigin, privateCredential, remoteFailure, remoteIdentifier, remoteJson, remoteKeys, remoteObject,
  remoteText, remoteVersion, type RemoteChatFetch } from "./http.js";

export interface LocalChatRouterOptions {
  readonly port: number;
  readonly sessionToken: string;
  readonly projectId: string;
  readonly fetch: RemoteChatFetch;
  readonly now: () => number;
  /** Rechecks the current computer connection and paired-session enrollment immediately before local effects. */
  readonly authorize: (delivery: RemoteChatDelivery) => Promise<boolean>;
}

/** Select the main conversation, existing decisions and read-only public agent progress. */
export function mainChatSnapshot(version: number, p: ProjectCockpitProjection, active: boolean): RemoteChatSnapshot {
  const selected = p.channels.find(channel => channel.id === p.selectedChannelId);
  if (selected?.kind !== "projectRoom") throw new Error("REMOTE_CHAT_MAIN_CHANNEL_INVALID");
  const main = p.agentActivity?.agents.find(agent => agent.responsibility === "manager");
  const plan = p.workHierarchy?.plan;
  return parseRemoteChatSnapshot({ version, projection: {
    loadedProjectId: p.loadedProjectId,
    projectName: p.projects.find(project => project.id === p.loadedProjectId)?.name ?? "Project",
    projectRevision: p.projectRevision, active, scope: p.scope,
    selectedChannelId: p.selectedChannelId, selectedChannelVersion: p.selectedChannelVersion,
    committed: p.committed.filter(entry => entry.channelId === p.selectedChannelId),
    ...(p.committedHistory === undefined ? {} : { committedHistory: p.committedHistory }),
    provisional: p.provisional.filter(entry => entry.channelId === p.selectedChannelId),
    ...(p.managerCommunication === undefined ? {} : { managerCommunication: {
      state: p.managerCommunication.state, observedAt: p.managerCommunication.observedAt,
      ...(p.managerCommunication.reasonCode === undefined ? {} : { reasonCode: p.managerCommunication.reasonCode }),
    } }),
    ...(p.agentQuestions === undefined ? {} : { agentQuestions: p.agentQuestions }),
    ...(p.chatImageGallery === undefined ? {} : { chatImageGallery: p.chatImageGallery }),
    ...(p.humanWaitDefaults === undefined ? {} : { humanWaitDefaults: p.humanWaitDefaults }),
    ...(p.agentActivity === undefined ? {} : { agentProgress: {
      asOfPosition: p.agentActivity.asOfPosition,
      rosterCount: p.agentActivity.rosterCount, activeAgentCount: p.agentActivity.activeAgentCount,
      agents: p.agentActivity.agents.map(entry => ({
        id: entry.agent.id, name: entry.agent.name, role: entry.agent.role, color: entry.agent.color,
        responsibility: entry.responsibility, status: entry.status, activeTaskCount: entry.activeTaskCount,
        tasks: entry.tasks.map(task => ({ id: task.id, key: task.key, title: task.title,
          state: task.state, attention: task.attention,
          ...(task.execution === undefined ? {} : { execution: task.execution }),
        })),
        narrative: entry.narrative.slice(-3).map(note => ({ narrativeId: note.narrativeId, committedAt: note.committedAt,
          body: note.body.slice(0, 2000), source: note.source,
          ...(note.workItemId === undefined ? {} : { workItemId: note.workItemId }),
        })),
        narrativeTruncated: entry.narrativeTruncated || entry.narrative.length > 3 || entry.narrative.some(note => note.body.length > 2000),
        ...(entry.liveStream === undefined ? {} : { liveStream: entry.liveStream
          .filter(activity => ["workNote", "publicCommentary", "runtimeStatus", "toolActivity"].includes(activity.kind)).slice(-6)
          .map(activity => ({ streamId: activity.streamId, committedAt: activity.committedAt,
            kind: activity.kind, body: activity.body.slice(0, 2000),
            ...(activity.workItemId === undefined ? {} : { workItemId: activity.workItemId }),
            ...(activity.agentId === undefined ? {} : { agentId: activity.agentId }),
            truncated: activity.truncated === true || activity.body.length > 2000,
            ...(activity.status === undefined ? {} : { status: activity.status }),
          })),
          liveStreamTruncated: entry.liveStreamTruncated === true || entry.liveStream.filter(activity =>
            ["workNote", "publicCommentary", "runtimeStatus", "toolActivity"].includes(activity.kind)).length > 6,
        }),
      })),
    } }),
    ...(main === undefined ? {} : { mainAgent: { id: main.agent.id, name: main.agent.name, status: main.status,
      ...(main.control === undefined ? {} : { control: main.control }),
      ...(main.liveStream === undefined ? {} : { liveStream: main.liveStream.filter(entry => entry.source === "runtime" &&
        ["assistantVisible", "publicCommentary", "toolActivity", "runtimeStatus"].includes(entry.kind)) }),
    } }),
    ...(plan === undefined ? {} : { planDecisionContext: { version: plan.version,
      ...(plan.review === undefined ? {} : { review: plan.review }),
      // ADR-359: several phases may wait for review at once.
      ...(plan.reviews === undefined ? {} : { reviews: plan.reviews }),
      ...(plan.proposal === undefined ? {} : { proposal: plan.proposal }),
      ...(plan.yourTasks === undefined ? {} : { yourTasks: plan.yourTasks }),
    } }),
    takeovers: (p.workHierarchy?.items ?? []).flatMap(item => item.takeover === undefined ? [] : [{
      id: item.id, title: item.title, version: item.version, takeover: item.takeover,
    }]),
  } });
}

/** Authenticate the local handshake once and refuse principal/process replacement while this bridge is attached. */
export class RemoteChatLocalRouter {
  readonly #options: LocalChatRouterOptions;
  readonly #origin: URL;
  readonly #token: string;
  #identity: { instanceId: string; tenantId: string; subjectId: string } | undefined;

  constructor(options: LocalChatRouterOptions) {
    this.#options = options;
    this.#origin = localChatOrigin(options.port);
    this.#token = privateCredential(options.sessionToken);
    remoteIdentifier(options.projectId);
  }

  /** Pair only after the authenticated local process and exact registered project have answered. */
  async initialize(): Promise<void> {
    const response = await this.#read("/handshake");
    if (response.status !== 200) throw new Error("REMOTE_CHAT_LOCAL_AUTHENTICATION_REQUIRED");
    const body = remoteObject(response.body);
    this.#identity = { instanceId: remoteIdentifier(body["instanceId"]), tenantId: remoteIdentifier(body["tenantId"]), subjectId: remoteIdentifier(body["subjectId"]) };
    await this.#snapshot();
  }

  /** Map a schema-validated command to one fixed local route, then recheck remote admission immediately before dispatch. */
  async execute(value: unknown): Promise<{ status: number; body: unknown }> {
    let delivery: RemoteChatDelivery;
    try {
      delivery = parseRemoteChatDelivery(value);
      if (delivery.projectId !== this.#options.projectId) return remoteFailure(403, "REMOTE_CHAT_PROJECT_DENIED");
      if (delivery.expiresAt <= this.#options.now()) return remoteFailure(410, "REMOTE_CHAT_REQUEST_EXPIRED");
      if (this.#identity === undefined) return remoteFailure(503, "REMOTE_CHAT_LOCAL_NOT_READY");
      if (!await this.#options.authorize(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
      const payload = delivery.payload ?? {};
      switch (delivery.operation) {
        case "snapshot": {
          remoteKeys(payload, [], []);
          const snapshot = await this.#snapshot();
          if (!await this.#admitted(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
          return { status: 200, body: snapshot };
        }
        case "history": return await this.#history(delivery, payload);
        case "image": return await this.#image(delivery, payload);
        case "send": return await this.#send(delivery, payload);
        case "question": return await this.#question(delivery, payload);
        case "decision": return await this.#decision(delivery, payload);
        case "stop": return await this.#stop(delivery, payload);
      }
    } catch (error) {
      return remoteFailure(400, error instanceof Error && error.message === "REMOTE_CHAT_LOCAL_IDENTITY_CHANGED"
        ? "REMOTE_CHAT_LOCAL_IDENTITY_CHANGED" : "REMOTE_CHAT_REQUEST_INVALID");
    }
  }

  async #admitted(delivery: RemoteChatDelivery): Promise<boolean> {
    return delivery.expiresAt > this.#options.now() && await this.#options.authorize(delivery);
  }

  async #snapshot(): Promise<RemoteChatSnapshot> {
    const identityResponse = await this.#read("/handshake");
    const identity = remoteObject(identityResponse.body);
    if (identityResponse.status !== 200 || this.#identity === undefined ||
        identity["instanceId"] !== this.#identity.instanceId || identity["tenantId"] !== this.#identity.tenantId || identity["subjectId"] !== this.#identity.subjectId) {
      throw new Error("REMOTE_CHAT_LOCAL_IDENTITY_CHANGED");
    }
    const project = encodeURIComponent(this.#options.projectId);
    const response = await this.#read(`/client/cockpit?projectId=${project}&views=`);
    if (response.status !== 200) throw new Error("REMOTE_CHAT_PROJECT_UNAVAILABLE");
    const envelope = remoteObject(response.body);
    const projection = parseCockpitProjection(envelope["projection"]);
    if (projection.loadedProjectId !== this.#options.projectId) throw new Error("REMOTE_CHAT_PROJECT_DENIED");
    const context = await this.#read(`/phase10/projects/${project}/commands`);
    if (context.status !== 200) throw new Error("REMOTE_CHAT_PROJECT_UNAVAILABLE");
    const current = remoteObject(context.body);
    if (current["projectId"] !== this.#options.projectId || typeof current["active"] !== "boolean") throw new Error("REMOTE_CHAT_PROJECT_DENIED");
    return mainChatSnapshot(remoteVersion(envelope["version"]), projection, current["active"]);
  }

  async #history(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    remoteKeys(payload, ["before", "limit"], []);
    const snapshot = await this.#snapshot();
    const limit = payload["limit"] === undefined ? 100 : remoteVersion(payload["limit"]);
    if (limit > 200) throw new Error("REMOTE_CHAT_REQUEST_INVALID");
    const params = new URLSearchParams({ projectId: this.#options.projectId, channelId: snapshot.projection.selectedChannelId, limit: String(limit) });
    if (payload["before"] !== undefined) params.set("before", remoteIdentifier(payload["before"]));
    if (!await this.#admitted(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
    const response = await this.#read(`/client/cockpit/history?${params}`);
    if (response.status !== 200) return this.#safeRefusal(response);
    const body = remoteObject(response.body);
    if (!Array.isArray(body["messages"]) || body["messages"].length > 200) throw new Error("REMOTE_CHAT_RESPONSE_INVALID");
    for (const message of body["messages"]) {
      validateCommittedEntry(message);
      if (remoteObject(message)["channelId"] !== snapshot.projection.selectedChannelId) throw new Error("REMOTE_CHAT_PROJECT_DENIED");
    }
    return { status: 200, body: parseRemoteChatHistory({ requestId: body["requestId"], correlationId: body["correlationId"],
      messages: body["messages"], history: validateChatHistoryWindow(body["history"], "REMOTE_CHAT_HISTORY_INVALID") }) };
  }

  /** Bind an opaque image ID to current project metadata before reading one bounded chunk. */
  async #image(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    remoteKeys(payload, ["imageId", "offset"]);
    const imageId = remoteIdentifier(payload["imageId"]);
    const offset = payload["offset"];
    if (!Number.isSafeInteger(offset) || Number(offset) < 0) throw new Error("REMOTE_CHAT_REQUEST_INVALID");
    const snapshot = await this.#snapshot();
    const image = snapshot.projection.chatImageGallery?.images.find(entry => entry.imageId === imageId);
    if (image === undefined) return remoteFailure(404, "CHAT_IMAGE_NOT_FOUND");
    if (Number(offset) >= image.byteLength) return remoteFailure(400, "CHAT_IMAGE_OFFSET_INVALID");
    if (!await this.#admitted(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
    const response = await this.#read(`/projects/${encodeURIComponent(this.#options.projectId)}/chat-images/${encodeURIComponent(imageId)}?offset=${Number(offset)}`);
    if (response.status !== 200) return this.#safeRefusal(response);
    const chunk = parseChatImageChunk(response.body);
    if (chunk.imageId !== image.imageId || chunk.mediaType !== image.mediaType || chunk.byteLength !== image.byteLength ||
        chunk.contentDigest !== image.contentDigest || chunk.offset !== offset ||
        chunk.nextOffset !== Math.min(Number(offset) + 786_432, image.byteLength)) throw new Error("REMOTE_CHAT_RESPONSE_INVALID");
    if (!await this.#admitted(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
    return { status: 200, body: chunk };
  }

  async #send(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    remoteKeys(payload, ["expectedVersion", "idempotencyKey", "content", "agentInput"], ["expectedVersion", "idempotencyKey", "content"]);
    const snapshot = await this.#snapshot();
    if (!snapshot.projection.active) return remoteFailure(409, "PROJECT_PAUSED_RESUME_REQUIRED");
    const body = { projectId: this.#options.projectId, expectedVersion: remoteVersion(payload["expectedVersion"]),
      content: remoteText(payload["content"], 64 * 1024), idempotencyKey: remoteIdentifier(payload["idempotencyKey"]),
      ...(payload["agentInput"] === undefined ? {} : { agentInput: this.#mainInput(snapshot, payload["agentInput"]) }),
    };
    const response = await this.#post(delivery, `/phase3/channels/${encodeURIComponent(snapshot.projection.selectedChannelId)}/messages`, body);
    if (response.status !== 202) return this.#safeRefusal(response);
    const channel = remoteObject(remoteObject(response.body)["channel"]);
    if (channel["channelId"] !== snapshot.projection.selectedChannelId) throw new Error("REMOTE_CHAT_PROJECT_DENIED");
    return { status: 202, body: { accepted: true, channelVersion: remoteVersion(channel["version"]) } };
  }

  #mainInput(snapshot: RemoteChatSnapshot, value: unknown) {
    const input = remoteObject(value);
    remoteKeys(input, ["mode", "agentId", "agentAttemptId", "expectedVersion"]);
    if (!["steer", "redirect"].includes(String(input["mode"])) || input["expectedVersion"] !== 1 ||
        input["agentId"] !== snapshot.projection.mainAgent?.id ||
        input["agentAttemptId"] !== snapshot.projection.mainAgent?.control?.agentAttemptId) throw new Error("REMOTE_CHAT_REQUEST_INVALID");
    return input;
  }

  async #question(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    remoteKeys(payload, ["questionId", "answer", "idempotencyKey"]);
    const questionId = remoteIdentifier(payload["questionId"]);
    const snapshot = await this.#snapshot();
    if (!snapshot.projection.agentQuestions?.some(question => question.questionId === questionId)) return remoteFailure(409, "AGENT_QUESTION_ALREADY_ANSWERED");
    const answer = remoteObject(payload["answer"]);
    if (answer["kind"] === "skip") remoteKeys(answer, ["kind"]);
    else if (answer["kind"] === "text") {
      remoteKeys(answer, ["kind", "text"]); remoteText(answer["text"], 2000, true);
    } else if (answer["kind"] === "choice") {
      remoteKeys(answer, ["kind", "choice", "note"], ["kind", "choice"]);
      remoteText(answer["choice"], 2000, true);
      if (answer["note"] !== undefined) remoteText(answer["note"], 2000, true);
    } else throw new Error("REMOTE_CHAT_REQUEST_INVALID");
    return await this.#post(delivery, `/projects/${encodeURIComponent(this.#options.projectId)}/questions/${encodeURIComponent(questionId)}/answer`,
      { answer, idempotencyKey: remoteIdentifier(payload["idempotencyKey"]) });
  }

  async #stop(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    remoteKeys(payload, ["agentId", "agentAttemptId", "expectedVersion", "idempotencyKey"]);
    const snapshot = await this.#snapshot();
    const main = snapshot.projection.mainAgent;
    if (!snapshot.projection.active || payload["agentId"] !== main?.id || payload["agentAttemptId"] !== main?.control?.agentAttemptId ||
        payload["expectedVersion"] !== 1 || main?.control === undefined) return remoteFailure(409, "AGENT_ATTEMPT_NOT_CURRENT");
    return await this.#post(delivery, `/projects/${encodeURIComponent(this.#options.projectId)}/agents/${encodeURIComponent(main.id)}/attempt-commands`,
      { action: "interrupt", agentAttemptId: payload["agentAttemptId"], expectedVersion: 1, idempotencyKey: remoteIdentifier(payload["idempotencyKey"]) });
  }

  async #decision(delivery: RemoteChatDelivery, payload: Record<string, unknown>) {
    const snapshot = await this.#snapshot();
    const expectedVersion = remoteVersion(payload["expectedVersion"]);
    const idempotencyKey = remoteIdentifier(payload["idempotencyKey"]);
    const project = `/projects/${encodeURIComponent(this.#options.projectId)}`;
    const plan = snapshot.projection.planDecisionContext;
    switch (payload["kind"]) {
      case "stage": {
        remoteKeys(payload, ["kind", "expectedVersion", "idempotencyKey", "stageId", "approvalId", "decision", "feedback"],
          ["kind", "expectedVersion", "idempotencyKey", "stageId", "approvalId", "decision"]);
        const waiting = plan?.reviews ?? (plan?.review === undefined ? [] : [plan.review]);
        if (expectedVersion !== plan?.version || !waiting.some(review => review.stageId === payload["stageId"] && review.approvalId === payload["approvalId"]) ||
            !["approve", "anotherRound"].includes(String(payload["decision"]))) return remoteFailure(409, "PLAN_REVIEW_NOT_CURRENT");
        return await this.#post(delivery, `${project}/plan/stages/${encodeURIComponent(remoteIdentifier(payload["stageId"]))}/decision`,
          { expectedVersion, idempotencyKey, approvalId: payload["approvalId"], decision: payload["decision"],
            ...(payload["feedback"] === undefined ? {} : { feedback: remoteText(payload["feedback"], 2000, true) }) });
      }
      case "proposal": {
        remoteKeys(payload, ["kind", "expectedVersion", "idempotencyKey", "proposalId", "decision", "reason"],
          ["kind", "expectedVersion", "idempotencyKey", "proposalId", "decision"]);
        if (expectedVersion !== plan?.version || payload["proposalId"] !== plan.proposal?.proposalId ||
            !["accept", "decline"].includes(String(payload["decision"]))) return remoteFailure(409, "PLAN_PROPOSAL_NOT_CURRENT");
        return await this.#post(delivery, `${project}/plan/proposals/${encodeURIComponent(remoteIdentifier(payload["proposalId"]))}/decision`,
          { expectedVersion, idempotencyKey, decision: payload["decision"],
            ...(payload["reason"] === undefined ? {} : { reason: remoteText(payload["reason"], 2000, true) }) });
      }
      case "takeover": {
        remoteKeys(payload, ["kind", "expectedVersion", "idempotencyKey", "taskId", "decision"]);
        if (!snapshot.projection.takeovers?.some(task => task.id === payload["taskId"] && task.version === expectedVersion) ||
            !["allow", "decline"].includes(String(payload["decision"]))) return remoteFailure(409, "TASK_TAKEOVER_NOT_PENDING");
        return await this.#post(delivery, `${project}/tasks/${encodeURIComponent(remoteIdentifier(payload["taskId"]))}/takeover/decision`,
          { expectedVersion, idempotencyKey, decision: payload["decision"] });
      }
      case "completeTask": {
        remoteKeys(payload, ["kind", "expectedVersion", "idempotencyKey", "taskId", "choice", "note"], ["kind", "expectedVersion", "idempotencyKey", "taskId"]);
        if (expectedVersion !== plan?.version || !plan.yourTasks?.some(task => task.taskId === payload["taskId"])) return remoteFailure(409, "PLAN_TASK_NOT_CURRENT");
        return await this.#post(delivery, `${project}/plan/edits`, { expectedVersion, idempotencyKey, ops: [{
          op: "completeTask", taskId: remoteIdentifier(payload["taskId"]),
          ...(payload["choice"] === undefined ? {} : { choice: remoteText(payload["choice"], 2000) }),
          ...(payload["note"] === undefined ? {} : { note: remoteText(payload["note"], 2000, true) }),
        }] });
      }
      default: throw new Error("REMOTE_CHAT_REQUEST_INVALID");
    }
  }

  async #post(delivery: RemoteChatDelivery, path: string, body: Record<string, unknown>) {
    if (!await this.#admitted(delivery)) return remoteFailure(403, "REMOTE_CHAT_SESSION_REVOKED");
    // Disconnecting the browser never aborts this local request or its accepted runtime work.
    try {
      return await this.#request(path, "POST", body);
    } catch {
      // The bridge cannot know whether a lost local response followed a committed effect.
      return remoteFailure(502, "REMOTE_CHAT_OUTCOME_UNKNOWN");
    }
  }

  #safeRefusal(response: { status: number; body: unknown }) {
    const body = remoteObject(response.body);
    const code = typeof body["code"] === "string" && /^[A-Z][A-Z0-9_]{2,95}$/u.test(body["code"]) ? body["code"] : "REMOTE_CHAT_LOCAL_REFUSED";
    return remoteFailure(response.status, code);
  }

  #read(path: string) { return this.#request(path, "GET"); }

  async #request(path: string, method: "GET" | "POST", body?: Record<string, unknown>) {
    const response = await this.#options.fetch(new URL(path, this.#origin), {
      method, headers: { Accept: "application/json", "X-Orchestra-Session": this.#token,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": String(body["idempotencyKey"]) }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), cache: "no-store", credentials: "omit", redirect: "error",
    });
    return { status: response.status, body: await remoteJson(response) };
  }
}
