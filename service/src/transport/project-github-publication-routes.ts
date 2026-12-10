/** Attempt-authorized GitHub publication and explicit journal reconciliation/retry. Commands retain their original operation identity; transport retries never invent a new publication. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ProjectGitHubPublicationAuthority, ProjectGitHubPublicationService } from "../application/index.js";
import {
  ProjectGitHubPublicationError, parseProjectGitHubPublicationCommand, parseProjectGitHubPublicationRecovery,
  publicationKey, publicationKeys, publicationObject,
} from "../domain/index.js";

/** FR-GIT-006: no human-session, Manager-conversation or ungranted publication route. */
export function registerProjectGitHubPublicationRoutes(server: FastifyInstance, dependencies: {
  readonly service: Pick<ProjectGitHubPublicationService, "execute">;
  readonly agent: (subjectId: string) => Promise<ProjectGitHubPublicationAuthority>;
}): void {

  /** Require a same-tenant execution attempt with repositoryPublish permission and revalidate its current grant. */
  const authority = async (request: FastifyRequest) => {
    if (request.orchestraAuth.method !== "agentAttempt") throw denied();
    const result = await dependencies.agent(request.orchestraAuth.subjectId);
    if (result.tenantId !== request.orchestraAuth.tenantId || result.readOnly || !result.githubOperations.includes("repositoryPublish")) throw denied();
    await result.validate();
    return result;
  };
  server.post("/agent/v1/github/publications", { bodyLimit: 16 * 1024 }, async (request, reply) => {
    const current = await authority(request);
    const command = parseProjectGitHubPublicationCommand(request.body);
    if (request.headers["idempotency-key"] !== command.operationId) throw invalid();
    await reply.header("Cache-Control", "no-store").send(await dependencies.service.execute("publish", command, current));
  });
  for (const action of ["reconcile", "retry"] as const) {
    server.post(`/agent/v1/github/publications/:operationId/${action}`, { bodyLimit: 16 * 1024 }, async (request, reply) => {
      const current = await authority(request);
      const body = publicationObject(request.body);
      publicationKeys(body, ["command", "expectedJournalVersion", "idempotencyKey"]);
      const command = parseProjectGitHubPublicationCommand(body["command"]);
      const recovery = parseProjectGitHubPublicationRecovery({ expectedJournalVersion: body["expectedJournalVersion"], idempotencyKey: body["idempotencyKey"] });
      if (command.operationId !== publicationKey(publicationObject(request.params)["operationId"]) || request.headers["idempotency-key"] !== recovery.idempotencyKey) throw invalid();
      await reply.header("Cache-Control", "no-store").send(await dependencies.service.execute(action, command, current, recovery));
    });
  }
}

/** Return a typed publication request error for mismatched route, command or replay identity. */
function invalid(): ProjectGitHubPublicationError { return new ProjectGitHubPublicationError("GITHUB_PUBLICATION_REQUEST_INVALID", 400); }

/** Distinguish missing publication authority from a failed or uncertain remote effect. */
function denied(): ProjectGitHubPublicationError { return new ProjectGitHubPublicationError("GITHUB_PUBLICATION_AUTHORITY_REQUIRED", 403); }
