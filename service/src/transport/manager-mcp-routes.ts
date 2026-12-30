/** Attempt-bound Manager MCP transport. Typed rejections are distinguishable from uncertain failures, with receipt-first guidance for commands that may have committed. */
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import type { AgentTaskBinding } from "../domain/index.js";
import { MANAGER_MCP_COMMANDS, dependencyOutputGuidance, isManagerMcpRead, managerToolFailure, type ManagerContextBridgeService } from "../application/index.js";
import type { OperationalDiagnosticEvent, OperationalDiagnosticsPort } from "../ports/index.js";

export interface ManagerMcpRouteObservations {
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly now?: () => number;
}

const TOOL_CALL_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

const STABLE_COMMAND_REJECTIONS = new Set([
  "MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT",
  "PROJECT_OUTPUT_BINDING_CHANGED",
  "PROJECT_OUTPUT_SEAL_CONFLICT",
  "PROJECT_OUTPUT_SEAL_INVALID",
  "TASK_RECOVERY_GIT_UNAVAILABLE",
  "TASK_RECOVERY_LEASE_INVALID",
  "TASK_RECOVERY_OUTPUT_INVALID",
  "TASK_RECOVERY_PACKET_UNAVAILABLE",
]);

/** Manager commands share the attempt-bound loopback bridge; consultant tokens confer no authority. */
export function registerManagerMcpRoutes(server: FastifyInstance, bridge: ManagerContextBridgeService, observations: ManagerMcpRouteObservations = {}): void {
  const requestDigests = new WeakMap<object, string>();
  for (const command of MANAGER_MCP_COMMANDS) {
    server.post(`/agent/v1/manager/${command}`, { bodyLimit: 128 * 1024,
      ...(isManagerMcpRead(command) ? {} : { preParsing: async (request, _reply, payload) => {
        const digest = createHash("sha256");
        const stream = Object.assign(new Transform({ transform(chunk: Buffer, _encoding, done) {
          digest.update(chunk); stream.receivedEncodedLength += chunk.length; done(null, chunk);
        } }), { receivedEncodedLength: 0 });
        payload.once("error", error => stream.destroy(error));
        stream.once("end", () => requestDigests.set(request, digest.digest("hex")));
        return payload.pipe(stream);
      } }),
    }, async (request, reply) => {
      const startedAt = observationTime(observations);
      let callId: string | undefined;
      let resultKnown = false;
      let disconnected = false;
      let scope: Pick<OperationalDiagnosticEvent, "projectId" | "attemptId" | "correlationId" | "causationId"> = {};
      const record = (event: OperationalDiagnosticEvent): void => {
        // Only the bridge/service's admitted coordinates enter this closure, never request fields or a bearer token.
        scope = { ...scope, ...(event.projectId === undefined ? {} : { projectId: event.projectId }),
          ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
          ...(event.correlationId === undefined ? {} : { correlationId: event.correlationId }),
          ...(event.causationId === undefined ? {} : { causationId: event.causationId }) };
        try {
          const finishedAt = observationTime(observations);
          void observations.diagnostics?.record({ subsystem: "toolGateway", stage: command, routeId: `/agent/v1/manager/${command}`,
            method: "POST", correlationId: request.orchestraCorrelationId || request.id, ...scope,
            ...(startedAt === undefined || finishedAt === undefined ? {} : { durationMs: Math.min(86_400_000, Math.max(0, finishedAt - startedAt)) }),
            ...event, requestId: callId ?? request.id, spanId: request.id,
            ...(callId === undefined ? {} : { operationId: `mcp-call:${callId}` }) }).catch(() => undefined);
        } catch { /* A failed or unavailable diagnostic sink never changes a command's result. */ }
      };
      const disconnect = (): void => {
        if (disconnected || reply.raw.writableFinished) return;
        disconnected = true;
        record({ severity: "warning", code: "MANAGER_MCP_CONNECTION_CLOSED", outcome: "degraded",
          reasonCode: resultKnown ? "MANAGER_MCP_RESPONSE_UNCONFIRMED" : "MANAGER_MCP_RESULT_UNKNOWN",
          counters: { resultKnown: resultKnown ? 1 : 0 } });
      };
      const cleanup = (): void => {
        request.raw.removeListener("aborted", disconnect);
        reply.raw.removeListener("close", closed);
        reply.raw.removeListener("finish", finished);
      };
      const closed = (): void => { disconnect(); cleanup(); };
      const finished = (): void => {
        record({ severity: "info", code: "MANAGER_MCP_HTTP_RESPONSE_FINISHED", outcome: "succeeded", statusCode: reply.statusCode,
          counters: { resultKnown: resultKnown ? 1 : 0 } });
        cleanup();
      };
      request.raw.once("aborted", disconnect);
      reply.raw.once("close", closed);
      reply.raw.once("finish", finished);
      try {
        if (request.orchestraAuth.method !== "agentAttempt") throw managerToolFailure("MANAGER_TOOL_AUTHORITY_REQUIRED", 403);
        const callHeader = request.headers["x-orchestra-tool-call-id"];
        if (callHeader !== undefined) {
          if (typeof callHeader !== "string" || !TOOL_CALL_ID.test(callHeader)) throw managerToolFailure("MANAGER_TOOL_CALL_ID_INVALID", 400);
          callId = callHeader.toLowerCase();
        }
        record({ severity: "info", code: "MANAGER_MCP_HTTP_STARTED", outcome: "started" });
        let transport: { binding: AgentTaskBinding; requestDigest: string } | undefined;
        const header = request.headers["x-orchestra-manager-binding"];
        if (header !== undefined) {
          try {
            if (isManagerMcpRead(command) || typeof header !== "string" || header.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(header)) throw new Error("header");
            const binding: unknown = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
            const requestDigest = requestDigests.get(request);
            if (binding === null || typeof binding !== "object" || Array.isArray(binding) || requestDigest === undefined) throw new Error("binding");
            transport = { binding: binding as AgentTaskBinding, requestDigest };
          } catch { throw managerToolFailure("MANAGER_TOOL_RUNTIME_BINDING_INVALID", 403); }
        }
        const result = await bridge.command(request.orchestraAuth.subjectId, command, request.body, transport,
          { ...(observations.now === undefined ? {} : { now: observations.now }), record });
        resultKnown = result["status"] !== "unknown";
        if (result["status"] === "rejected") reply.code(Number(result["statusCode"] ?? 400));
        if (disconnected) record({ severity: !resultKnown || result["status"] === "rejected" ? "warning" : "info", code: "MANAGER_MCP_RESULT_AFTER_DISCONNECT",
          outcome: !resultKnown ? "failed" : result["status"] === "rejected" ? "refused" : "succeeded", statusCode: reply.statusCode,
          counters: { resultKnown: resultKnown ? 1 : 0 } });
        return result;
      } catch (error) {
        // A failed read has no command effect. A failed mutation may have committed before its response was lost.
        const failure = error as { statusCode?: number; orchestraReasonCode?: string; message?: string };
        const code = failure.orchestraReasonCode ?? (/^[A-Z][A-Z0-9_]{0,127}$/u.test(failure.message ?? "") ? failure.message! : "MANAGER_TOOL_COMMAND_FAILED");
        const dependencyInstruction = dependencyOutputGuidance(code);
        const status = failure.statusCode ?? (/AUTHORITY/u.test(code) ? 403 :
          dependencyInstruction || /CONFLICT|MISMATCH/u.test(code) || STABLE_COMMAND_REJECTIONS.has(code) ? 409 : 500);
        resultKnown = status < 500;
        const reasonCode = typeof failure.orchestraReasonCode === "string" && /^[A-Z][A-Z0-9_]{2,63}$/u.test(failure.orchestraReasonCode)
          ? failure.orchestraReasonCode : "MANAGER_TOOL_COMMAND_FAILED";
        record({ severity: status < 500 ? "warning" : "error", code: "MANAGER_MCP_HTTP_" + (status < 500 ? "REJECTED" : "FAILED"),
          reasonCode, outcome: status < 500 ? "refused" : "failed", statusCode: status });
        if (disconnected) record({ severity: "warning", code: "MANAGER_MCP_RESULT_AFTER_DISCONNECT", reasonCode,
          outcome: status < 500 ? "refused" : "failed", statusCode: status, counters: { resultKnown: resultKnown ? 1 : 0 } });
        return reply.code(status).send({ status: status < 500 ? "rejected" : "unknown", code,
          ...(dependencyInstruction && { instruction: dependencyInstruction }),
          ...(code === "MANAGER_CONTEXT_CHANGED_RESTART_READ" ? { instruction: "This read's data changed. Restart it without a cursor; do not combine different snapshots." } : {}),
          ...(status < 500 ? {} : { instruction: isManagerMcpRead(command) ? "This read failed; retry it if needed. No project command was submitted."
            : "Read read_project_context(section=receipts, recordId=requestId) before retrying. Reuse the same requestId for an identical retry." }) });
      }
    });
  }
}

/** Optional observation clocks are isolated from request behavior, including when an injected clock fails. */
function observationTime(observations: ManagerMcpRouteObservations): number | undefined {
  try { const value = observations.now?.(); return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
  catch { return undefined; }
}
