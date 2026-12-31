/** Local-human provider account settings, model discovery and login lifecycle commands. Credential values remain in the vault; routes carry references and versioned profile decisions. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import type {
  ProviderAccountAuthority,
  ProviderCapabilityCenter,
  ProviderAccountService,
} from "../application/index.js";
import {
  PROVIDER_AUTHENTICATION_METHODS,
  PROVIDER_KINDS,
  PROVIDER_RUNTIME_KINDS,
} from "../domain/index.js";
import type { AuthenticatedSubject } from "./auth.js";
import { CHECKABLE_PROVIDERS, AGENT_SIGN_IN_RUNTIME_KINDS, PROVIDER_MODEL_SORTS, PROVIDER_MODEL_CAPABILITIES } from "../ports/index.js";

type ProviderAccountRouteService = Pick<
  ProviderAccountService,
  | "projection"
  | "browseModels"
  | "refreshProjection"
  | "setModelPreferences"
  | "create"
  | "connectCustomModel"
  | "refreshCustomModel"
  | "beginLogin"
  | "markAwaitingHuman"
  | "startVerification"
  | "completeVerification"
  | "cancelLogin"
  | "attachCredential"
  | "disconnect"
  | "remove"
  | "beginAgentSignIn"
  | "cancelAgentSignIn"
  | "signOutAgent"
>;

export interface ProviderAccountRouteAuthorizer {
  authorize(subject: AuthenticatedSubject): Promise<boolean> | boolean;
}

export interface ProviderAccountRouteDependencies {
  readonly service: ProviderAccountRouteService;
  readonly capabilities?: ProviderCapabilityCenter;
  readonly fingerprint: (preimage: string) => string;
  readonly authorizer: ProviderAccountRouteAuthorizer;
}

/** Human-only loopback control plane for ADR-119 provider profiles. */
export function registerProviderAccountRoutes(
  server: FastifyInstance,
  dependencies: ProviderAccountRouteDependencies,
): void {
  const capabilities = dependencies.capabilities;
  if (capabilities) {
    server.get("/settings/provider-accounts/capabilities", async (request, reply) => {
      const authority = await authorize(request, dependencies);
      const query = object(request.query);
      exactKeys(query, ["runtimeKind"]);
      const runtimeKind = enumValue(query["runtimeKind"], CHECKABLE_PROVIDERS);
      const settings = await dependencies.service.projection(authority, { cachedOnly: true });
      await reply.header("Cache-Control", "no-store").send(await capabilities.inspect(settings, runtimeKind, dependencies.fingerprint));
    });
    server.post("/settings/provider-accounts/capabilities", async (request, reply) => {
      const authority = await authorize(request, dependencies);
      const body = object(request.body);
      exactKeys(body, ["runtimeKind", "modelId", "confirmationId", "acceptLiveUsage"]);
      if (body["acceptLiveUsage"] !== true) throw invalid();
      const runtimeKind = enumValue(body["runtimeKind"], CHECKABLE_PROVIDERS);
      const confirmationId = identifier(body["confirmationId"]);
      const modelId = boundedText(body["modelId"], 128);
      const settings = await dependencies.service.projection(authority, { cachedOnly: true });
      await reply.code(202).send(await capabilities.inspect(settings, runtimeKind, dependencies.fingerprint, { modelId, confirmationId }));
    });
  }

  server.post("/settings/provider-accounts/custom", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    // ADR-411: an API account adds its name and `kind: "api"`; a Local server sends neither.
    exactKeys(body, ["expectedVersion", "idempotencyKey", "url", ...(body["credentialRef"] === undefined ? [] : ["credentialRef", "vaultVersion"]),
      ...(body["label"] === undefined ? [] : ["label"]), ...(body["kind"] === undefined ? [] : ["kind"])]);
    if (body["kind"] !== undefined && body["kind"] !== "api") throw invalid();
    if (body["label"] !== undefined && (typeof body["label"] !== "string" || /[\x00-\x1f\x7f]/u.test(body["label"]))) throw invalid();
    try {
      await dependencies.service.connectCustomModel({ ...command(body, dependencies), url: boundedText(body["url"], 2048),
        ...(body["credentialRef"] === undefined ? {} : { credentialRef: identifier(body["credentialRef"]), vaultVersion: positiveInteger(body["vaultVersion"]) }),
        ...(body["label"] === undefined ? {} : { label: boundedText(body["label"], 128) }),
        ...(body["kind"] === undefined ? {} : { kind: "api" as const }) }, authority);
      await reply.code(201).send(await dependencies.service.projection(authority, { cachedOnly: true }));
    } catch (error) { throw customModelFailure(error); }
  });
  server.post("/settings/provider-accounts/:providerProfileId/custom/refresh", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "expectedProfileRevision", "idempotencyKey"]);
    try {
      await dependencies.service.refreshCustomModel(profileCommand(request, body, dependencies), authority);
      await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
    } catch (error) { throw customModelFailure(error); }
  });
  server.get("/settings/provider-accounts/openrouter/models", async (request, reply) => {
    await authorize(request, dependencies);
    const query = object(request.query);
    exactKeys(query, ["sort", "capability", "query", "offset"]);
    const offset = typeof query["offset"] === "string" && /^\d{1,4}$/u.test(query["offset"]) ? Number(query["offset"]) : NaN;
    if (!Number.isInteger(offset) || offset < 0 || offset > 4096 || typeof query["query"] !== "string" ||
        query["query"].length > 128 || /[\x00-\x1f\x7f]/u.test(query["query"])) throw invalid();
    try {
      await reply.send(await dependencies.service.browseModels({
        sort: enumValue(query["sort"], PROVIDER_MODEL_SORTS),
        capability: enumValue(query["capability"], PROVIDER_MODEL_CAPABILITIES),
        query: query["query"], offset,
      }));
    } catch (error) {
      if (error instanceof Error && "statusCode" in error) throw error;
      const reason = error instanceof Error && /^(?:OPENROUTER_MODEL_DISCOVERY_HTTP_\d{3}|OPENROUTER_(?:MODEL_CATALOG_INVALID|RESPONSE_TOO_LARGE)|MODEL_DISCOVERY_UNAVAILABLE)$/u.test(error.message)
        ? error.message : "OPENROUTER_MODEL_DISCOVERY_FAILED";
      throw Object.assign(new Error(reason), { statusCode: 503, orchestraReasonCode: reason });
    }
  });

  server.get("/settings/provider-accounts", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    await reply.send(await dependencies.service.projection(authority));
  });

  server.get("/settings/provider-accounts/saved", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });

  server.post("/settings/provider-accounts/refresh", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, []);
    await reply.send(await dependencies.service.refreshProjection(authority));
  });

  server.post("/settings/provider-accounts/model-preferences", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, ["expectedVersion", "idempotencyKey", "runtimeKind", "enabledModelIds", "defaultModelId",
      ...(Object.hasOwn(body, "imageModelId") ? ["imageModelId"] : []),
      ...(Object.hasOwn(body, "imageProviderProfileId") ? ["imageProviderProfileId"] : [])]);
    const ids = body["enabledModelIds"];

    /** Validate provider model identifiers while retaining the empty sentinel used by preference commands. */
    const modelId = (value: unknown): string => {
      if (typeof value !== "string" || (value !== "" && !/^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(value))) throw invalid();
      return value;
    };
    const shortlist = body["runtimeKind"] === "openrouter-api" || body["runtimeKind"] === "ollama-local";
    if (!Array.isArray(ids) || (!shortlist && ids.length === 0) || ids.length > (shortlist ? 4096 : 128)) throw invalid();
    await dependencies.service.setModelPreferences({
      ...command(body, dependencies),
      runtimeKind: enumValue(body["runtimeKind"], [...PROVIDER_RUNTIME_KINDS, "ollama-local"]),
      enabledModelIds: ids.map(modelId), defaultModelId: modelId(body["defaultModelId"]),
      ...(Object.hasOwn(body, "imageModelId") ? { imageModelId: modelId(body["imageModelId"]) } : {}),
      ...(Object.hasOwn(body, "imageProviderProfileId") ? { imageProviderProfileId: body["imageProviderProfileId"] === ""
        ? "" : identifier(body["imageProviderProfileId"]) } : {}),
    }, authority);
    await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });

  server.post("/settings/provider-accounts", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const body = object(request.body);
    exactKeys(body, [
      "expectedVersion", "idempotencyKey", "providerKind", "runtimeKind",
      "label", "accountHint", "authenticationMethod", "driverId",
    ]);
    await dependencies.service.create({
      ...command(body, dependencies),
      providerKind: enumValue(body["providerKind"], PROVIDER_KINDS),
      runtimeKind: enumValue(body["runtimeKind"], PROVIDER_RUNTIME_KINDS),
      label: boundedText(body["label"], 128),
      ...(body["accountHint"] === null
        ? {}
        : { accountHint: boundedText(body["accountHint"], 128) }),
      authenticationMethod: enumValue(
        body["authenticationMethod"],
        PROVIDER_AUTHENTICATION_METHODS,
      ),
      driverId: identifier(body["driverId"]),
    }, authority);
    await reply.code(201).send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });

  // ADR-419: the agent's own sign-in through its ACP connector. The browser opens on this computer; the answer is the
  // saved projection, whose card carries the sign-in's state.
  // ADR-496: `account: "anthropicApi"` addresses Claude Code's separate Anthropic API sign-in instead of its usual one.
  server.post("/settings/provider-accounts/agents/:runtimeKind/sign-in", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const account = signInAccount(request.body);
    try {
      dependencies.service.beginAgentSignIn(pathAgentRuntimeKind(request), authority, ...(account === undefined ? [] : [account] as const));
    } catch (error) { throw agentSignInFailure(error); }
    await reply.code(202).send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });
  server.delete("/settings/provider-accounts/agents/:runtimeKind/sign-in", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const account = signInAccount(request.body);
    try {
      dependencies.service.cancelAgentSignIn(pathAgentRuntimeKind(request), ...(account === undefined ? [] : [account] as const));
    } catch (error) { throw agentSignInFailure(error); }
    await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });
  server.post("/settings/provider-accounts/agents/:runtimeKind/sign-out", async (request, reply) => {
    const authority = await authorize(request, dependencies);
    const account = signInAccount(request.body);
    try {
      await dependencies.service.signOutAgent(pathAgentRuntimeKind(request), authority, ...(account === undefined ? [] : [account] as const));
    } catch (error) { throw agentSignInFailure(error); }
    await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
  });

  mutation(server, dependencies, "login", "beginLogin", []);
  mutation(server, dependencies, "login/awaiting", "markAwaitingHuman", ["sessionId"]);
  mutation(server, dependencies, "verification/start", "startVerification", ["sessionId"]);
  mutation(server, dependencies, "verification/complete", "completeVerification", []);
  mutation(server, dependencies, "login/cancel", "cancelLogin", ["sessionId"]);
  mutation(server, dependencies, "disconnect", "disconnect", []);

  server.post(
    "/settings/provider-accounts/:providerProfileId/credential",

    async (request, reply) => {
      const authority = await authorize(request, dependencies);
      const body = object(request.body);
      exactKeys(body, [
        "expectedVersion", "expectedProfileRevision", "idempotencyKey",
        "credentialRef", "vaultVersion",
      ]);
      await dependencies.service.attachCredential({
        ...profileCommand(request, body, dependencies),
        credentialRef: identifier(body["credentialRef"]),
        vaultVersion: positiveInteger(body["vaultVersion"]),
      }, authority);
      await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
    },
  );

  server.delete(
    "/settings/provider-accounts/:providerProfileId",

    async (request, reply) => {
      const authority = await authorize(request, dependencies);
      const body = object(request.body);
      exactKeys(body, [
        "expectedVersion", "expectedProfileRevision", "idempotencyKey",
        "confirmation",
      ]);
      const providerProfileId = pathProfileId(request);
      if (body["confirmation"] !== providerProfileId) throw invalid();
      await dependencies.service.remove({
        ...profileCommand(request, body, dependencies),
      }, authority);
      await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
    },
  );
}

/** Register the supported login/verification/disconnection transitions with their exact profile revision and optional session binding. */
function mutation(
  server: FastifyInstance,
  dependencies: ProviderAccountRouteDependencies,
  path: string,
  operation:
    | "beginLogin"
    | "markAwaitingHuman"
    | "startVerification"
    | "completeVerification"
    | "cancelLogin"
    | "disconnect",
  additionalKeys: readonly "sessionId"[],
): void {
  server.post(
    `/settings/provider-accounts/:providerProfileId/${path}`,

    async (request, reply) => {
      const authority = await authorize(request, dependencies);
      const body = object(request.body);
      exactKeys(body, [
        "expectedVersion", "expectedProfileRevision", "idempotencyKey",
        ...additionalKeys,
      ]);
      const base = profileCommand(request, body, dependencies);
      if (operation === "beginLogin") {
        await dependencies.service.beginLogin(base, authority);
        return await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
      }
      if (operation === "completeVerification") {
        await dependencies.service.completeVerification(base, authority);
        return await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
      }
      if (operation === "disconnect") {
        await dependencies.service.disconnect(base, authority);
        return await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
      }
      if (operation === "startVerification") {
        await dependencies.service.startVerification(
          body["sessionId"] === null
            ? base
            : { ...base, sessionId: identifier(body["sessionId"]) },
          authority,
        );
        return await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
      }
      const sessionCommand = { ...base, sessionId: identifier(body["sessionId"]) };
      if (operation === "markAwaitingHuman") {
        await dependencies.service.markAwaitingHuman(sessionCommand, authority);
      } else {
        await dependencies.service.cancelLogin(sessionCommand, authority);
      }
      return await reply.send(await dependencies.service.projection(authority, { cachedOnly: true }));
    },
  );
}

/** Require local-human settings access and derive provider-metadata attribution from the authenticated principal. */
async function authorize(
  request: FastifyRequest,
  dependencies: ProviderAccountRouteDependencies,
): Promise<ProviderAccountAuthority> {
  if (
    request.orchestraAuth.method !== "localSession" ||
    !(await dependencies.authorizer.authorize(request.orchestraAuth))
  ) {
    throw forbidden();
  }
  return {
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    actorId: request.orchestraAuth.subjectId,
    correlationId: request.orchestraCorrelationId,
    classification: ["provider-account-metadata"],
  };
}

/** Fingerprint the sorted top-level body fields and validate the aggregate version/replay key for application deduplication. */
function command(
  body: Record<string, unknown>,
  dependencies: ProviderAccountRouteDependencies,
): {
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
} {
  const idempotencyKey = identifier(body["idempotencyKey"]);
  const fingerprint = dependencies.fingerprint(JSON.stringify(
    Object.fromEntries(Object.entries(body).sort(([left], [right]) => left.localeCompare(right))),
  ));
  if (!/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error("PROVIDER_ACCOUNT_FINGERPRINT_INVALID");
  return {
    expectedVersion: nonNegativeInteger(body["expectedVersion"]),
    idempotencyKey,
    idempotencyFingerprint: fingerprint,
  };
}

/** Add the addressed profile and its expected revision to the shared versioned command envelope. */
function profileCommand(
  request: FastifyRequest,
  body: Record<string, unknown>,
  dependencies: ProviderAccountRouteDependencies,
) {
  return {
    ...command(body, dependencies),
    providerProfileId: pathProfileId(request),
    expectedProfileRevision: positiveInteger(body["expectedProfileRevision"]),
  };
}

/** Read the bounded profile identifier from route parameters rather than a mutable request body field. */
function pathProfileId(request: FastifyRequest): string {
  return identifier(object(request.params)["providerProfileId"]);
}

/** Require an object envelope before validating provider settings fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require precisely the fields for each profile operation, including declared nullable fields. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
    throw invalid();
  }
}

/** Admit only registered provider/runtime/authentication or catalog-filter values. */
function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw invalid();
  return value as T;
}

/** Require bounded profile, session, credential-reference and replay identifiers. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) {
    throw invalid();
  }
  return value;
}

/** Trim nonblank settings text after bounding its original length and rejecting NUL. */
function boundedText(value: unknown, maximum: number): string {
  if (
    typeof value !== "string" || value.trim().length === 0 ||
    value.length > maximum || value.includes("\0")
  ) throw invalid();
  return value.trim();
}

/** Allow initial aggregate version zero while rejecting unsafe or negative values. */
function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid();
  return value as number;
}

/** Require an existing positive profile or vault revision. */
function positiveInteger(value: unknown): number {
  const parsed = nonNegativeInteger(value);
  if (parsed === 0) throw invalid();
  return parsed;
}

/** Return a stable provider-account validation failure without echoing settings input. */
function invalid(): Error {
  return Object.assign(new Error("PROVIDER_ACCOUNT_REQUEST_INVALID"), {
    statusCode: 400,
    orchestraReasonCode: "PROVIDER_ACCOUNT_REQUEST_INVALID",
  });
}

/** Distinguish absent local-human settings authority from a provider authentication failure. */
function forbidden(): Error {
  return Object.assign(new Error("PROVIDER_ACCOUNT_HUMAN_ONLY"), {
    statusCode: 403,
    orchestraReasonCode: "PROVIDER_ACCOUNT_HUMAN_ONLY",
  });
}

/** ADR-419: only the agents whose connectors sign in; anything else is an invalid request, never echoed. */
function pathAgentRuntimeKind(request: FastifyRequest): string {
  return enumValue(object(request.params)["runtimeKind"], AGENT_SIGN_IN_RUNTIME_KINDS);
}

/** A sign-in already running is a conflict; a service without connector sign-in says so by code. */
/** ADR-496: the optional separate account a sign-in addresses; only `anthropicApi` exists. */
function signInAccount(body: unknown): "anthropicApi" | undefined {
  const value = object(body);
  if (Object.keys(value).some((key) => key !== "account")) throw invalid();
  const account = value["account"];
  if (account === undefined) return undefined;
  if (account !== "anthropicApi") throw invalid();
  return account;
}

function agentSignInFailure(error: unknown): unknown {
  const name = error instanceof Error ? error.name : undefined;
  if (name === "AgentSignInConflictError") {
    return Object.assign(new Error("AGENT_SIGN_IN_IN_PROGRESS"), { statusCode: 409, orchestraReasonCode: "AGENT_SIGN_IN_IN_PROGRESS" });
  }
  if (name === "ProviderAccountDriverError" && (error as Error).message === "AGENT_SIGN_IN_UNAVAILABLE") {
    return Object.assign(new Error("AGENT_SIGN_IN_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "AGENT_SIGN_IN_UNAVAILABLE" });
  }
  return error;
}

/** Expose recognized custom-endpoint reason codes as URL validation or service failures; leave other errors to the shared handler. */
function customModelFailure(error: unknown): unknown {
  if (error instanceof Error && /^CUSTOM_MODEL_[A-Z0-9_]+$/u.test(error.message)) {
    return Object.assign(new Error(error.message), {
      statusCode: error.message.endsWith("URL_INVALID") || error.message.endsWith("ACCOUNT_INVALID") ? 400 : 503, orchestraReasonCode: error.message });
  }
  return error;
}
