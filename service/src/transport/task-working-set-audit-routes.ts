/** Project-authorized working-set checkpoint lineage without checkpoint content. Missing entries and mismatched committed scope share the same not-found result. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  TaskWorkingSetCheckpointServiceError,
  type TaskWorkingSetCheckpointService,
} from "../application/index.js";
export interface TaskWorkingSetAuditRouteDependencies {
  readonly checkpoints: Pick<TaskWorkingSetCheckpointService, "auditIndex">;
  readonly authorizer: {
    authorize(input: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
    }): Promise<boolean>;
  };
}

/** Human-authorized, read-only, content-minimized ADR-115 checkpoint lineage. */
export function registerTaskWorkingSetAuditRoutes(
  server: FastifyInstance,
  dependencies: TaskWorkingSetAuditRouteDependencies,
): void {
  server.get(
    "/projects/:projectId/tasks/:taskId/working-set-audit",

    async (request, reply) => {
      const params = object(request.params);
      exactKeys(params, ["projectId", "taskId"]);
      const projectId = identifier(params["projectId"]);
      const taskId = identifier(params["taskId"]);
      const query = object(request.query);
      exactKeys(query, query["limit"] === undefined ? [] : ["limit"]);
      await authorize(request, dependencies, projectId);
      try {
        const audit = await dependencies.checkpoints.auditIndex({
          tenantId: request.orchestraAuth.tenantId,
          projectId,
          taskId,
          ...(query["limit"] === undefined
            ? {}
            : { limit: positiveInteger(query["limit"]) }),
        });
        if (audit.entries.length === 0) throw notFound();
        await reply.send(audit);
      } catch (error) {
        if (
          error instanceof TaskWorkingSetCheckpointServiceError &&
          error.message === "TASK_WORKING_SET_COMMITTED_SCOPE_INVALID"
        ) throw notFound();
        throw error;
      }
    },
  );
}

/** Check tenant, subject and project access before reading a Task’s checkpoint audit. */
async function authorize(
  request: FastifyRequest,
  dependencies: TaskWorkingSetAuditRouteDependencies,
  projectId: string,
): Promise<void> {
  if (
    !(await dependencies.authorizer.authorize({
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      projectId,
    }))
  ) {
    throw notFound();
  }
}

/** Require object route parameters and audit query fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Reject unexpected audit selectors; only the addressed Task and optional limit are supported. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) throw invalid();
}

/** Validate bounded project/Task identifiers before checkpoint lookup. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) throw invalid();
  return value;
}

/** Parse a decimal page limit from 1 through 1000 without accepting coercible numeric formats. */
function positiveInteger(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,3}$/u.test(value)) {
    throw invalid();
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 1_000) throw invalid();
  return parsed;
}

/** Classify malformed audit queries as client request errors. */
function invalid(): Error {
  return Object.assign(new Error("TASK_WORKING_SET_AUDIT_INVALID"), {
    statusCode: 400,
  });
}

/** Hide inaccessible or absent checkpoint lineage behind a single missing-resource response. */
function notFound(): Error {
  return Object.assign(new Error("TASK_WORKING_SET_AUDIT_NOT_FOUND"), {
    statusCode: 404,
  });
}
