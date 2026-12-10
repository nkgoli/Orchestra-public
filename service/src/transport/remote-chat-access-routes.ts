/** ADR-368: phone access over loopback HTTP for the local human — the gateway address and key reference, the bridge's state, pairing codes, paired phones, on and off. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RemoteChatAccessView } from "@orchestra/schemas/wire/remote-chat-access";
import { RemoteChatAccessError, type RemoteChatAccessService, type RemoteChatAccessState } from "../application/index.js";
import type { AuthenticatedSubject } from "./auth.js";

export interface RemoteChatAccessRouteDependencies {
  readonly access: Pick<RemoteChatAccessService, "keyStorage" | "settings" | "saveSettings" | "state" | "turnOn" | "newCode" | "disconnect" | "turnOff">;
  /** Local human session only, and a project must be one the human registered. */
  authorize(subject: AuthenticatedSubject, projectId?: string): boolean | Promise<boolean>;
}

/** Register the phone access routes. Every response is the whole view, so the desktop renders what the service authored. */
export function registerRemoteChatAccessRoutes(server: FastifyInstance, dependencies: RemoteChatAccessRouteDependencies): void {
  /** Agent endpoint credentials never read or change phone access. */
  const authorize = async (request: FastifyRequest, projectId?: string): Promise<void> => {
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("REMOTE_CHAT_ACCESS_AUTHORITY_REQUIRED", 403);
    }
  };
  const command = (request: FastifyRequest, key: string) => ({ subjectId: request.orchestraAuth.subjectId,
    correlationId: request.orchestraCorrelationId, idempotencyKey: key });
  /** The pairing link is a credential, so no response is ever cached. */
  const send = async (reply: FastifyReply): Promise<void> => {
    const [settings, state] = await Promise.all([dependencies.access.settings(), dependencies.access.state()]);
    const view: RemoteChatAccessView = { version: settings.version,
      ...(settings.gatewayOrigin === undefined ? {} : { gatewayOrigin: settings.gatewayOrigin }),
      ...(settings.key === undefined ? {} : { key: settings.key }),
      keyStorage: dependencies.access.keyStorage, access: wireState(state) };
    await reply.header("Cache-Control", "no-store").send(view);
  };
  const run = async (reply: FastifyReply, action: () => Promise<unknown>): Promise<void> => {
    try { await action(); } catch (error) {
      if (error instanceof RemoteChatAccessError) throw failure(error.code, error.statusCode);
      throw error;
    }
    await send(reply);
  };

  server.get("/remote-chat/access", async (request, reply) => {
    await authorize(request);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    await send(reply);
  });
  server.put("/remote-chat/access/settings", async (request, reply) => {
    await authorize(request);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "idempotencyKey", "gatewayOrigin", "key"]);
    if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0) throw invalid();
    const key = bodyReplayKey(request, body);
    await run(reply, () => dependencies.access.saveSettings({ ...command(request, key),
      expectedVersion: Number(body["expectedVersion"]), gatewayOrigin: body["gatewayOrigin"], key: body["key"] }));
  });
  server.post("/remote-chat/access", async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["idempotencyKey", "projectId"]);
    if (typeof body["projectId"] !== "string") throw invalid();
    await authorize(request, body["projectId"]);
    const key = bodyReplayKey(request, body);
    await run(reply, () => dependencies.access.turnOn({ ...command(request, key), projectId: body["projectId"] }));
  });
  server.post("/remote-chat/access/pairings", async (request, reply) => {
    await authorize(request);
    exactKeys(object(request.body ?? {}), []);
    await run(reply, () => dependencies.access.newCode(command(request, headerReplayKey(request))));
  });
  server.delete<{ Params: { sessionId: string } }>("/remote-chat/access/phones/:sessionId", async (request, reply) => {
    await authorize(request);
    await run(reply, () => dependencies.access.disconnect({ ...command(request, headerReplayKey(request)), sessionId: request.params.sessionId }));
  });
  server.delete("/remote-chat/access", async (request, reply) => {
    await authorize(request);
    await run(reply, () => dependencies.access.turnOff(command(request, headerReplayKey(request))));
  });
}

/** Gateway times are epoch milliseconds; the desktop receives RFC 3339 instants it only formats. */
function wireState(state: RemoteChatAccessState): RemoteChatAccessView["access"] {
  if (state.state !== "on") return state;
  const iso = (milliseconds: number) => new Date(milliseconds).toISOString();
  return {
    state: "on", projectId: state.projectId, connected: state.connected, settingsChanged: state.settingsChanged,
    ...(state.pairing === undefined ? {} : { pairing: { pairingUrl: state.pairing.pairingUrl, expiresAt: iso(state.pairing.expiresAt) } }),
    ...(state.phones === undefined ? {} : { phones: state.phones.map((phone) => ({ sessionId: phone.sessionId,
      ...(phone.pairedAt === undefined ? {} : { pairedAt: iso(phone.pairedAt) }), expiresAt: iso(phone.expiresAt) })) }),
  };
}

/** The header and body replay keys must match. */
function bodyReplayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/** Requests without a body carry their replay key in the header alone. */
function headerReplayKey(request: FastifyRequest): string {
  const key = request.headers["idempotency-key"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key)) throw invalid();
  return key;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require precisely the named fields. */
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) throw invalid();
}

/** Typed request failure; the server's error envelope carries the reason code. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed phone access requests are client errors. */
function invalid(): Error {
  return failure("REMOTE_CHAT_ACCESS_REQUEST_INVALID", 400);
}
