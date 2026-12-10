/** Separate local-human GitHub connection administration from attempt-scoped tool discovery/calls. Agent projections omit vault coordinates and expose only their granted operation set. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ProjectGitHubAgentAuthority, ProjectGitHubAuthority, ProjectGitHubService } from "../application/index.js";
import { ProjectGitHubError, canonicalize, gitHubAuthenticationKeys, gitHubExactKeys, gitHubObject, parseGitHubCredential, parseGitHubRepository, type CanonicalValue } from "../domain/index.js";

/** FR-GIT-006: human connection control and distinct attempt-bound MCP routes. */
export function registerProjectGitHubRoutes(server: FastifyInstance, dependencies: {
  readonly service: ProjectGitHubService;
  readonly digest: (value: string) => string;
  /** Set only when the separate sealed-history publication routes/gateway are installed. */
  readonly publicationTools?: boolean;
  readonly human: (subject: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }) => Promise<ProjectGitHubAuthority | undefined>;
  readonly agent: (subjectId: string) => Promise<ProjectGitHubAgentAuthority>;
}): void {

  /** Resolve project connection authority only for a local human session. */
  const human = async (request: FastifyRequest) => {
    if (request.orchestraAuth.method !== "localSession") throw denied();
    const authority = await dependencies.human({ ...request.orchestraAuth, projectId: identifier(gitHubObject(request.params)["projectId"]) });
    if (authority === undefined) throw denied();
    return authority;
  };

  /** Resolve attempt-bound GitHub authority and reject a tenant mismatch; services revalidate operation grants. */
  const agent = async (request: FastifyRequest) => {
    if (request.orchestraAuth.method !== "agentAttempt") throw denied();
    const authority = await dependencies.agent(request.orchestraAuth.subjectId);
    if (authority.tenantId !== request.orchestraAuth.tenantId) throw denied();
    return authority;
  };
  server.get("/projects/:projectId/github", async (request, reply) => {
    await reply.header("Cache-Control", "no-store").send(await dependencies.service.projection(await human(request)));
  });
  server.get("/projects/:projectId/github/cli-account", async (request, reply) => {
    await human(request);
    await reply.header("Cache-Control", "no-store").send(await dependencies.service.cliAccount());
  });
  for (const operation of ["connect", "disconnect"] as const) {
    server.post(`/projects/:projectId/github/${operation}`, async (request, reply) => {
      const authority = await human(request);
      const body = gitHubObject(request.body);
      gitHubExactKeys(body, ["expectedVersion", "idempotencyKey", ...(operation === "connect" ? ["repository", ...gitHubAuthenticationKeys(body)] : [])]);
      if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0) throw invalid();
      const idempotencyKey = identifier(body["idempotencyKey"]);
      if (request.headers["idempotency-key"] !== idempotencyKey) throw invalid();
      const command = { expectedVersion: Number(body["expectedVersion"]), idempotencyKey,
        idempotencyFingerprint: dependencies.digest(canonicalize({ operation, projectId: authority.projectId, ...body } as CanonicalValue)) };
      const result = operation === "connect"
        ? await dependencies.service.connect({ ...command, repository: parseGitHubRepository(body["repository"]), ...parseGitHubCredential(body) }, authority)
        : await dependencies.service.disconnect(command, authority);
      await reply.header("Cache-Control", "no-store").send(result);
    });
  }
  server.get("/agent/v1/github/tools", async (request, reply) => {
    const authority = await agent(request);
    await reply.header("Cache-Control", "no-store").send({ tools: await dependencies.service.tools(authority),
      publicationAllowed: dependencies.publicationTools === true && authority.githubOperations.includes("repositoryPublish") });
  });
  server.get("/agent/v1/github/connection", async (request, reply) => {
    const authority = await agent(request);
    await authority.validate();
    const projection = await dependencies.service.projection(authority);
    await authority.validate();
    const { credentialRef: _credentialRef, vaultVersion: _vaultVersion, ...metadata } = projection;
    await reply.header("Cache-Control", "no-store").send({ ...metadata, githubOperations: [...authority.githubOperations] });
  });
  server.post("/agent/v1/github/call", async (request, reply) => {
    const authority = await agent(request);
    const body = gitHubObject(request.body);
    gitHubExactKeys(body, ["name", "arguments", "idempotencyKey"]);
    const command = { name: identifier(body["name"]), arguments: body["arguments"], idempotencyKey: identifier(body["idempotencyKey"]) };
    if (request.headers["idempotency-key"] !== command.idempotencyKey) throw invalid();
    await reply.header("Cache-Control", "no-store").send(await dependencies.service.call(command, authority));
  });
}

/** Validate bounded connection command keys, project IDs and tool names before dispatch. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Classify malformed GitHub commands and replay-key mismatches as request errors. */
function invalid(): ProjectGitHubError { return new ProjectGitHubError("GITHUB_REQUEST_INVALID", 400); }

/** Report absent GitHub authority without converting it to a provider connectivity failure. */
function denied(): ProjectGitHubError { return new ProjectGitHubError("GITHUB_AUTHORITY_REQUIRED", 403); }
