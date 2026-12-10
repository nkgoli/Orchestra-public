/** Local human maintenance of one exact running service; shutdown never chooses Task recovery. */
import type { FastifyInstance } from "fastify";
import { httpErrorEnvelope } from "./error-envelope.js";

/** Register only when the process entry point can close every owned resource. */
export function registerServiceMaintenanceRoutes(server: FastifyInstance, options: {
  readonly instanceId: string;
  readonly busy: () => boolean;
  readonly fence: () => void;
  readonly stop: () => void;
  /** Queue only; the service-owned worker performs maintenance asynchronously under its existing fences. */
  readonly requestTaskCheckoutMaintenance?: () => void;
  readonly brokerInstanceId?: () => string | undefined;
  readonly rebindBroker?: (broker: { port: number; token: string; instanceId: string }, expectedInstanceId: string) => Promise<void>;
}): void {
  let acceptedKey: string | undefined;
  const checkoutMaintenanceKeys = new Set<string>();
  server.addHook("preHandler", async (request, reply) => {
    if (acceptedKey !== undefined && request.method !== "GET" && request.url !== "/local/service/stop") {
      return reply.code(503).send(httpErrorEnvelope(503, "SERVICE_STOPPING", "The local service is stopping", request.id, request.orchestraCorrelationId));
    }
  });
  server.get("/local/service/status", async (request, reply) => {
    if (request.orchestraAuth.method !== "localSession" || request.headers.origin !== undefined) return reply.code(403).send(
      httpErrorEnvelope(403, "SERVICE_STOP_AUTHORITY_REQUIRED", "Local maintenance authority is required", request.id, request.orchestraCorrelationId));
    return { instanceId: options.instanceId, busy: options.busy(), stopping: acceptedKey !== undefined, ...(options.brokerInstanceId === undefined ? {} : { brokerInstanceId: options.brokerInstanceId() }) };
  });
  if (options.rebindBroker !== undefined) server.post("/local/service/credential-broker", async (request, reply) => {
    const fail = (status: number, code: string) => reply.code(status).send(
      httpErrorEnvelope(status, code, "Native broker connection was refused", request.id, request.orchestraCorrelationId));
    if (request.orchestraAuth.method !== "localSession" || request.headers.origin !== undefined) return fail(403, "SERVICE_BROKER_AUTHORITY_REQUIRED");
    const body = request.body as Record<string, unknown> | undefined;
    if (body === null || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).sort().join(",") !== "broker,expectedBrokerInstanceId,instanceId") return fail(400, "SERVICE_BROKER_INVALID");
    if (body["instanceId"] !== options.instanceId) return fail(409, "SERVICE_INSTANCE_CHANGED");
    const broker = body["broker"] as Record<string, unknown> | undefined;
    if (broker === null || typeof broker !== "object" || Array.isArray(broker) ||
        Object.keys(broker).sort().join(",") !== "instanceId,port,token" ||
        !Number.isSafeInteger(broker["port"]) || Number(broker["port"]) < 1 || Number(broker["port"]) > 65535 ||
        typeof broker["token"] !== "string" || !/^[a-f0-9]{64}$/.test(broker["token"]) ||
        typeof broker["instanceId"] !== "string" || !/^native-broker-[a-f0-9]{32}$/.test(broker["instanceId"]) ||
        typeof body["expectedBrokerInstanceId"] !== "string" || !/^native-broker-[a-f0-9]{32}$/.test(body["expectedBrokerInstanceId"])) return fail(400, "SERVICE_BROKER_INVALID");
    try {
      await options.rebindBroker!({ port: Number(broker["port"]), token: broker["token"], instanceId: broker["instanceId"] }, body["expectedBrokerInstanceId"]);
    } catch { return fail(409, "SERVICE_BROKER_REBIND_UNAVAILABLE"); }
    return { instanceId: options.instanceId, brokerInstanceId: broker["instanceId"], status: "connected" };
  });
  if (options.requestTaskCheckoutMaintenance !== undefined) server.post("/local/service/maintenance/task-checkouts", async (request, reply) => {
    const fail = (status: number, code: string) => reply.code(status).send(
      httpErrorEnvelope(status, code, "Local checkout maintenance was refused", request.id, request.orchestraCorrelationId));
    if (request.orchestraAuth.method !== "localSession" || request.headers.origin !== undefined) return fail(403, "SERVICE_MAINTENANCE_AUTHORITY_REQUIRED");
    const key = request.headers["idempotency-key"];
    const body = request.body as { readonly instanceId?: unknown } | undefined;
    if (typeof key !== "string" || !/^[a-zA-Z0-9-]{8,128}$/.test(key) || body === null || typeof body !== "object" ||
        Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, "instanceId")) return fail(400, "SERVICE_MAINTENANCE_INVALID");
    if (body.instanceId !== options.instanceId) return fail(409, "SERVICE_INSTANCE_CHANGED");
    if (!checkoutMaintenanceKeys.has(key)) {
      // Exact in-instance replay is bounded without evicting a receipt and replaying its hint.
      if (checkoutMaintenanceKeys.size >= 256) return fail(429, "SERVICE_MAINTENANCE_RECEIPT_CAPACITY");
      try { options.requestTaskCheckoutMaintenance!(); }
      catch { return fail(503, "SERVICE_MAINTENANCE_UNAVAILABLE"); }
      checkoutMaintenanceKeys.add(key);
    }
    return reply.code(202).send({ instanceId: options.instanceId, status: "queued" });
  });
  server.post("/local/service/stop", async (request, reply) => {
    const fail = (status: number, code: string) => reply.code(status).send(
      httpErrorEnvelope(status, code, "The local service stop was refused", request.id, request.orchestraCorrelationId));
    if (request.orchestraAuth.method !== "localSession" || request.headers.origin !== undefined) return fail(403, "SERVICE_STOP_AUTHORITY_REQUIRED");
    const key = request.headers["idempotency-key"];
    const body = request.body as { instanceId?: unknown } | undefined;
    if (typeof key !== "string" || !/^[a-zA-Z0-9-]{8,128}$/.test(key) || body === null || typeof body !== "object" || Object.keys(body).length !== 1) return fail(400, "SERVICE_STOP_INVALID");
    if (body.instanceId !== options.instanceId) return fail(409, "SERVICE_INSTANCE_CHANGED");
    if (acceptedKey !== undefined && key !== acceptedKey) return fail(409, "SERVICE_STOP_IN_PROGRESS");
    if (acceptedKey === undefined) {
      if (options.busy()) return fail(409, "SERVICE_WORK_ACTIVE");
      acceptedKey = key;
      options.fence();
      // Flush the receipt before close() drains HTTP and its event stores.
      reply.raw.once("finish", options.stop);
    }
    return reply.code(202).send({ instanceId: options.instanceId, status: "stopping" });
  });
}
