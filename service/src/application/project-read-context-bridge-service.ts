/** ADR-234: revocable read capability for one exact consultation participant turn. */
import type { ProjectReadContextBinding, ProjectReadContextBridgePort } from "../ports/index.js";
import type { CollaborationAuthority } from "./collaboration-service.js";
import type { ProjectCorpusAuthority } from "./project-corpus-service.js";

export interface ProjectReadContextAuthority {
  readonly corpus: ProjectCorpusAuthority;
  readonly memory: CollaborationAuthority;
}

/** Issue revocable consultation read capabilities and derive corpus/memory authority only while the exact participant binding remains current. */
export class ProjectReadContextBridgeService implements ProjectReadContextBridgePort {
  readonly #sessions = new Map<string, { readonly binding: ProjectReadContextBinding; readonly tokenDigest: string }>();
  /** Inject token issuance/matching and live binding checks; raw bearer tokens are returned to callers, not stored in the session map. */
  constructor(private readonly options: {
    readonly onSessionRevoked?: (subjectId: string) => void;
    readonly tenantId: string;
    readonly nextId: () => string;
    readonly digest: (value: string) => string;
    readonly capabilities: {
      issue(): { readonly bearerToken: string; readonly tokenDigest: string };
      matches(candidate: string, expectedDigest: string): boolean;
    };
    readonly isCurrent: (binding: ProjectReadContextBinding) => Promise<boolean>;
  }) {}

  /** Validate the project/round/receipt binding, retain a copy and return a new subject with its bearer token. */
  provision(binding: ProjectReadContextBinding) {
    if (!binding.projectId || !binding.agentId || !binding.consultationId || !binding.contextReceiptId ||
        !Number.isSafeInteger(binding.projectRevision) || binding.projectRevision < 1 ||
        !Number.isSafeInteger(binding.round) || binding.round < 1 || !/^[a-f0-9]{64}$/u.test(binding.contextHash)) {
      throw new Error("PROJECT_READ_CONTEXT_INVALID");
    }
    const capability = this.options.capabilities.issue();
    const subjectId = `project-read:${this.options.nextId()}`;
    this.#sessions.set(subjectId, { binding: structuredClone(binding), tokenDigest: capability.tokenDigest });
    return { subjectId, bearerToken: capability.bearerToken };
  }

  /** Match the token to an issued subject; per-operation current-authority checks happen separately. */
  authenticate(bearerToken: string): { readonly tenantId: string; readonly subjectId: string } | null {
    for (const [subjectId, session] of this.#sessions) {
      if (this.options.capabilities.matches(bearerToken, session.tokenDigest)) return { tenantId: this.options.tenantId, subjectId };
    }
    return null;
  }

  /** Remove the capability and notify the revocation hook only when a session actually existed. */
  revoke(subjectId: string): void {
    if (this.#sessions.delete(subjectId)) this.options.onSessionRevoked?.(subjectId);
  }

  /** Recheck current binding and revocation after the async lookup, then derive read scope pinned to the consultation receipt. */
  async authority(subjectId: string): Promise<ProjectReadContextAuthority | undefined> {
    if (!subjectId.startsWith("project-read:")) return undefined;
    const session = this.#sessions.get(subjectId);
    if (session === undefined || !await this.options.isCurrent(session.binding) || this.#sessions.get(subjectId) !== session) {
      throw Object.assign(new Error("PROJECT_READ_CONTEXT_AUTHORITY_CHANGED"), {
        statusCode: 409, orchestraReasonCode: "PROJECT_READ_CONTEXT_AUTHORITY_CHANGED",
      });
    }
    const binding = session.binding;
    const common = { tenantId: this.options.tenantId, projectId: binding.projectId, correlationId: binding.consultationId };
    return {
      corpus: {
        ...common, workItemId: binding.consultationId, logicalAgentId: binding.agentId,
        attemptId: subjectId, classifications: ["internal"], repositoryScope: "project",
        rootContextReceiptId: binding.contextReceiptId, rootContextReceiptHash: binding.contextHash,
        destination: `runtime:${binding.runtimeKind ?? "opaque"}:model:${this.options.digest(binding.configuredModel ?? "opaque").slice(0, 32)}`,
        actor: { id: binding.agentId, agentAttemptId: subjectId, executorId: "executor:consultation" },
      },
      memory: { ...common, actorId: binding.agentId, actorKind: "agent", classification: ["internal"] },
    };
  }
}
