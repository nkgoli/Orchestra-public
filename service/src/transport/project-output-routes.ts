/** Project-authorized reads of submitted output revisions. Storage adapters enforce containment; media responses download with MIME sniffing disabled. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { parseSubmittedOutputReference, type SubmittedOutputReference } from "../domain/index.js";

export interface ProjectOutputRouteAuthorizer {
  authorize(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly projectId: string;
  }): Promise<boolean>;
}

export interface ProjectOutputRouteDependencies {
  readonly authorizer: ProjectOutputRouteAuthorizer;
  /** Resolve one opaque local text-file citation through retained project Task custody, never in the HTTP layer. */
  readonly readLinkedFile?: (projectId: string, reference: string) => Promise<unknown | undefined>;
  readonly readFile: (
    projectId: string,
    relativePath: string,
    attemptId?: string,
    output?: SubmittedOutputReference,
  ) => Promise<unknown>;
  readonly readMedia: (
    projectId: string,
    relativePath: string,
    attemptId?: string,
    output?: SubmittedOutputReference,
  ) => Promise<{ readonly content: Buffer; readonly mediaType: string }>;
}

/** Authenticated, read-only access to bounded files in one project's output root. */
export function registerProjectOutputRoutes(
  server: FastifyInstance,
  dependencies: ProjectOutputRouteDependencies,
): void {
  server.get("/projects/linked-file", async (request, reply) => {
    const query = object(request.query);
    exactKeys(query, ["projectId", "ref"]);
    const projectId = identifier(query["projectId"]);
    await authorize(request, dependencies, projectId);
    const reference = query["ref"];
    if (typeof reference !== "string" || reference.length === 0 || reference.length > 4096 ||
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(reference)) throw invalid();
    const file = await dependencies.readLinkedFile?.(projectId, reference);
    if (file === undefined) throw notFound();
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(file);
  });
  for (const media of [false, true]) {
    const route = media ? "/projects/output-file/media" : "/projects/output-file";
    server.get(route, async (request, reply) => {
      const query = object(request.query);
      exactKeys(
        query,
        query["outputRevision"] !== undefined
          ? ["projectId", "relativePath", "workItemId", "submissionId", "outputRevision"]
          : query["agentAttemptId"] === undefined
          ? ["projectId", "relativePath"]
          : ["projectId", "relativePath", "agentAttemptId"],
      );
      const projectId = identifier(query["projectId"]);
      await authorize(request, dependencies, projectId);
      try {
        const relativePath = outputPath(query["relativePath"]);
        const attemptId = query["agentAttemptId"] === undefined
          ? undefined : identifier(query["agentAttemptId"]);
        let output: SubmittedOutputReference | undefined;
        if (query["outputRevision"] !== undefined) {
          try { output = parseSubmittedOutputReference(query); } catch { throw invalid(); }
        }
        if (media) {
          const file = await dependencies.readMedia(projectId, relativePath, attemptId, output);
          await reply
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Disposition", "attachment")
            .type(file.mediaType).send(file.content);
          return;
        }
        await reply.header("Cache-Control", "no-store").send(await dependencies.readFile(projectId, relativePath, attemptId, output));
      } catch (error) {
        if (error instanceof Error && error.name === "ProjectOutputFileError") {
          // Authority/path failures stay indistinguishable; actionable format/size failures
          // are exposed only after project authorization and containment succeeded.
          if (media && [
            "OUTPUT_FILE_TOO_LARGE", "OUTPUT_FILE_FORMAT_UNSUPPORTED", "OUTPUT_FILE_CHANGED",
          ].includes(error.message)) {
            throw Object.assign(new Error(error.message), {
              orchestraReasonCode: error.message,
              statusCode: error.message === "OUTPUT_FILE_TOO_LARGE" ? 413
                : error.message === "OUTPUT_FILE_CHANGED" ? 409 : 415,
            });
          }
          throw notFound();
        }
        throw error;
      }
    });
  }
}

/** Hide output for projects outside the caller’s grant before resolving any file reference. */
async function authorize(
  request: FastifyRequest,
  dependencies: ProjectOutputRouteDependencies,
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

/** Require an object query before validating its exact output-reference shape. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Require exactly the fields for managed-file, attempt or submitted-revision reads. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid();
  }
}

/** Validate bounded project/attempt identifiers before calling storage adapters. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Bound the requested relative-path text and reject NUL; actual path containment is the output adapter’s responsibility. */
function outputPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    value.includes("\0")
  ) {
    throw invalid();
  }
  return value;
}

/** Classify malformed output queries as client errors without echoing their values. */
function invalid(): Error {
  return Object.assign(new Error("PROJECT_OUTPUT_INVALID"), {
    statusCode: 400,
  });
}

/** Use the same missing-resource result for inaccessible projects and hidden output files. */
function notFound(): Error {
  return Object.assign(new Error("PROJECT_OUTPUT_NOT_FOUND"), {
    statusCode: 404,
  });
}
