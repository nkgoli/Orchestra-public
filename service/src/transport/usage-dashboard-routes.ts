/** REQ-1/FR-COST-003: authenticated, project-scoped usage dashboard read. The service authors every aggregate; the client only renders. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { UsageDashboardProjection, UsageRange } from "../application/index.js";

const RANGES: readonly UsageRange[] = ["24h", "7d", "30d", "all"];

export interface UsageDashboardRouteDependencies {
  readonly dashboard: {
    read(input: {
      readonly tenantId: string;
      readonly projectId: string;
      readonly range: UsageRange;
    }): Promise<UsageDashboardProjection>;
  };
  readonly authorizer: {
    authorize(input: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
    }): Promise<boolean>;
  };
}

/** Human-authorized, read-only usage dashboard for one registered project. */
export function registerUsageDashboardRoutes(
  server: FastifyInstance,
  dependencies: UsageDashboardRouteDependencies,
): void {
  server.get("/projects/:projectId/usage-dashboard", async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["projectId"]);
    const projectId = identifier(params["projectId"]);
    const query = object(request.query);
    exactKeys(query, query["range"] === undefined ? [] : ["range"]);
    const range = query["range"] === undefined ? "24h" : rangeValue(query["range"]);
    await authorize(request, dependencies, projectId);
    const dashboard = await dependencies.dashboard.read({
      tenantId: request.orchestraAuth.tenantId,
      projectId,
      range,
    });
    await reply.send(dashboard);
  });
}

/** Check tenant, subject and project access before reading usage. */
async function authorize(
  request: FastifyRequest,
  dependencies: UsageDashboardRouteDependencies,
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

/** Require object route parameters and query fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Reject unexpected selectors; only the addressed project and optional range are supported. */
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

/** Validate a bounded project identifier before lookup. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) throw invalid();
  return value;
}

/** Admit only the enumerated dashboard ranges. */
function rangeValue(value: unknown): UsageRange {
  if (typeof value !== "string" || !RANGES.includes(value as UsageRange)) {
    throw invalid();
  }
  return value as UsageRange;
}

/** Classify malformed dashboard queries as client request errors. */
function invalid(): Error {
  return Object.assign(new Error("USAGE_DASHBOARD_INVALID"), {
    statusCode: 400,
  });
}

/** Hide inaccessible or absent projects behind a single missing-resource response. */
function notFound(): Error {
  return Object.assign(new Error("USAGE_DASHBOARD_NOT_FOUND"), {
    statusCode: 404,
  });
}
