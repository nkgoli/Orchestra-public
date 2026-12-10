/** ADR-327: the human's adjustable limits over HTTP — the Settings values with every limit's bounds and value in force, and limits.json as read at start. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ADJUSTABLE_LIMIT_APPLIES_LABELS,
  ADJUSTABLE_LIMIT_GROUPS,
  ADJUSTABLE_LIMIT_GROUP_LABELS,
  ADJUSTABLE_LIMIT_KEYS,
  ADJUSTABLE_LIMITS,
  AdjustableLimitError,
  LIMITS_FILE_NAME,
  limitsFileTemplate,
  type AdjustableLimitDefinition,
  type AdjustableLimitsPort,
  type AdjustableLimitValues,
  type LimitsFileReading,
} from "../domain/index.js";
import type { LimitSettingsView } from "@orchestra/schemas/wire/limits";
import type { AuthenticatedSubject } from "./auth.js";

export interface LimitSettingsRouteDependencies {
  readonly settings: {
    settings(): Promise<{ readonly version: number; readonly values: AdjustableLimitValues }>;
    update(command: { readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string;
      readonly expectedVersion: number; readonly values: unknown }): Promise<{ readonly version: number; readonly values: AdjustableLimitValues }>;
    readonly limits: AdjustableLimitsPort;
    readonly file: LimitsFileReading;
  };
  /** Told after a change, so live consumers (such as queued subagent turns) see it now. */
  changed?(): void;
  /** Local human session only. */
  authorize(subject: AuthenticatedSubject): boolean | Promise<boolean>;
}

/** Register the limit settings routes. */
export function registerLimitSettingsRoutes(server: FastifyInstance, dependencies: LimitSettingsRouteDependencies): void {
  /** Agent endpoint credentials never read or change a limit. */
  const authorize = async (request: FastifyRequest): Promise<void> => {
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth)) {
      throw failure("LIMIT_SETTINGS_AUTHORITY_REQUIRED", 403);
    }
  };
  /** Every limit with its bounds and the value in force, in the order the Limits tab shows them. */
  const view = (settings: { readonly version: number; readonly values: AdjustableLimitValues }): LimitSettingsView => {
    const file = dependencies.settings.file;
    return {
      version: settings.version,
      groups: ADJUSTABLE_LIMIT_GROUPS.map((id) => ({ id, label: ADJUSTABLE_LIMIT_GROUP_LABELS[id] })),
      limits: ADJUSTABLE_LIMIT_GROUPS.flatMap((group) => ADJUSTABLE_LIMIT_KEYS.filter((key) => ADJUSTABLE_LIMITS[key].group === group)
        .map((key) => {
          const definition: AdjustableLimitDefinition = ADJUSTABLE_LIMITS[key];
          const value = dependencies.settings.limits.value(key);
          return { key, group, label: definition.label, description: definition.description, unitLabel: definition.unitLabel,
            source: definition.source, appliesLabel: ADJUSTABLE_LIMIT_APPLIES_LABELS[definition.applies],
            default: definition.default, minimum: definition.minimum, maximum: definition.maximum, value,
            changed: value !== definition.default };
        })),
      file: { name: LIMITS_FILE_NAME, status: file.status, rejected: file.rejected.map(({ key, code }) => ({ key, code })),
        template: limitsFileTemplate() },
    };
  };
  server.get("/settings/limits", async (request) => {
    await authorize(request);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return view(await dependencies.settings.settings());
  });
  server.put("/settings/limits", async (request) => {
    await authorize(request);
    const body = object(request.body);
    if (Object.keys(body).some((key) => !["expectedVersion", "idempotencyKey", "values"].includes(key))) throw invalid();
    if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0) throw invalid();
    let saved;
    try {
      saved = await dependencies.settings.update({ subjectId: request.orchestraAuth.subjectId, correlationId: request.orchestraCorrelationId,
        idempotencyKey: replayKey(request, body), expectedVersion: Number(body["expectedVersion"]), values: body["values"] });
    } catch (error) {
      // A refused value names its reason; the key the person typed stays in their own form.
      if (error instanceof AdjustableLimitError) throw failure(error.code, 400);
      throw error;
    }
    dependencies.changed?.();
    return view(saved);
  });
}

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Typed request failure; the server's error envelope carries the reason code. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed limit requests are client errors. */
function invalid(): Error {
  return failure("LIMIT_SETTINGS_REQUEST_INVALID", 400);
}
