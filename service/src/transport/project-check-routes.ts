/** ADR-344: the human's check list for a project and one result's check output. Only the local human session reads or changes them. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PROJECT_CHECK_LIMITS, ProjectCheckError, type ProjectCheckSettings } from "../domain/index.js";
import { PROJECT_CHECK_PRESETS } from "../application/index.js";
import type { ProjectCheckRunView, ProjectChecksView } from "@orchestra/schemas/wire/checks";
import type { AuthenticatedSubject } from "./auth.js";

export type { ProjectCheckRunView } from "@orchestra/schemas/wire/checks";

export interface ProjectCheckRouteDependencies {
  settings(projectId: string): Promise<{ readonly version: number; readonly settings: ProjectCheckSettings }>;
  update(projectId: string, command: { readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string;
    readonly expectedVersion: number; readonly settings: unknown }): Promise<{ readonly version: number; readonly settings: ProjectCheckSettings }>;
  run(projectId: string, candidateId: string): Promise<ProjectCheckRunView>;
  /** Local human session for a registered project. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the check routes. */
export function registerProjectCheckRoutes(server: FastifyInstance, dependencies: ProjectCheckRouteDependencies): void {
  /** Agent endpoint credentials never read or change the human's checks. */
  const project = async (request: FastifyRequest, extra: readonly string[] = []): Promise<Record<string, string>> => {
    const params = object(request.params);
    if (Object.keys(params).some(key => key !== "projectId" && !extra.includes(key))) throw invalid();
    for (const key of ["projectId", ...extra]) if (!identifier(params[key])) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, params["projectId"] as string)) {
      throw failure("PROJECT_CHECKS_NOT_FOUND", 404);
    }
    return params as Record<string, string>;
  };
  /** The saved list with the bounds the editor shows. */
  const view = (saved: { readonly version: number; readonly settings: ProjectCheckSettings }): ProjectChecksView => ({
    version: saved.version,
    settings: { commands: saved.settings.commands.map(entry => ({ ...entry })), holdMerge: saved.settings.holdMerge,
      timeoutMinutes: saved.settings.timeoutMinutes,
      ...(saved.settings.engineering ? { engineering: { ...saved.settings.engineering } } : {}) },
    limits: { commands: PROJECT_CHECK_LIMITS.commands, name: PROJECT_CHECK_LIMITS.name, command: PROJECT_CHECK_LIMITS.command,
      timeoutMinutes: { ...PROJECT_CHECK_LIMITS.timeoutMinutes } },
    // ADR-480: checks the human can add in one step; the editor lists them and adds none itself.
    presets: PROJECT_CHECK_PRESETS.map(({ id, name, command, description }) => ({ id, name, command, description })),
  });
  server.get("/projects/:projectId/checks", async (request) => {
    const { projectId } = await project(request);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return view(await dependencies.settings(projectId!));
  });
  server.put("/projects/:projectId/checks", async (request) => {
    const { projectId } = await project(request);
    const body = object(request.body);
    if (Object.keys(body).some(key => !["expectedVersion", "idempotencyKey", "settings"].includes(key))) throw invalid();
    if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0) throw invalid();
    try {
      return view(await dependencies.update(projectId!, { subjectId: request.orchestraAuth.subjectId, correlationId: request.orchestraCorrelationId,
        idempotencyKey: replayKey(request, body), expectedVersion: Number(body["expectedVersion"]), settings: body["settings"] }));
    } catch (error) {
      // A refused list names its reason; the person's edits stay in their own form.
      if (error instanceof ProjectCheckError) throw failure(error.code, 400);
      throw error;
    }
  });
  server.get("/projects/:projectId/workspace/candidates/:candidateId/checks", async (request) => {
    const { projectId, candidateId } = await project(request, ["candidateId"]);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return dependencies.run(projectId!, candidateId!);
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

/** A bounded identifier. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** Typed request failure. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed check requests are client errors. */
function invalid(): Error {
  return failure("PROJECT_CHECKS_REQUEST_INVALID", 400);
}
