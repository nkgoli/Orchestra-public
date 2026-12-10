/** ADR-375: one Task's complete Work view item for the human's app; the cockpit may carry the Task as a summary. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { TaskDetailView } from "@orchestra/schemas/wire/task-detail";
import type { AuthenticatedSubject } from "./auth.js";

export interface TaskDetailRouteDependencies {
  /** The Task's complete item, or undefined when the project has no such Task. */
  taskDetail(scope: { readonly tenantId: string; readonly projectId: string; readonly workItemId: string }): Promise<TaskDetailView["item"] | undefined>;
  /** Local human session only; the project must be registered. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the read of one Task's complete item. An unknown project or Task, or another reader, is not found. */
export function registerTaskDetailRoutes(server: FastifyInstance, dependencies: TaskDetailRouteDependencies): void {
  server.get("/projects/:projectId/tasks/:workItemId", async (request): Promise<TaskDetailView> => {
    const { projectId, workItemId } = taskParams(request);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) throw notFound();
    const item = await dependencies.taskDetail({ tenantId: request.orchestraAuth.tenantId, projectId, workItemId });
    if (item === undefined) throw notFound();
    return { item };
  });
}

/** Read and validate the project and Task path parameters. */
function taskParams(request: FastifyRequest): { readonly projectId: string; readonly workItemId: string } {
  const params = object(request.params);
  if (Object.keys(params).some((key) => key !== "projectId" && key !== "workItemId") ||
    !identifier(params["projectId"]) || !identifier(params["workItemId"])) throw invalid();
  return { projectId: params["projectId"] as string, workItemId: params["workItemId"] as string };
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** A bounded identifier. */
function identifier(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** A malformed read is a client error. */
function invalid(): Error {
  return Object.assign(new Error("TASK_DETAIL_REQUEST_INVALID"), { statusCode: 400 });
}

/** One answer for an unknown project or Task and for another reader, so the route reveals nothing. */
function notFound(): Error {
  return Object.assign(new Error("TASK_DETAIL_NOT_FOUND"), { statusCode: 404 });
}
