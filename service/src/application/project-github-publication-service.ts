/** FR-GIT-006: exact Task grants, sealed-source admission and durable remote target CAS. */
import { canonicalize, parseGitHubCredential, type GitHubCredential, type CanonicalValue, type CommittedDomainEvent, type JsonObject } from "../domain/index.js";
import {
  PROJECT_GITHUB_PUBLICATION_SCHEMA, ProjectGitHubPublicationError, parseProjectGitHubPublicationCommand,
  parseProjectGitHubPublicationNativeReceipt, parseProjectGitHubPublicationRecovery, publicationBranch,
  publicationIdentifier, publicationObject, publicationVersion,
  type ProjectGitHubPublicationAction, type ProjectGitHubPublicationCommand, type ProjectGitHubPublicationNativeReceipt,
  type ProjectGitHubPublicationReceipt, type ProjectGitHubPublicationRecovery,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort, ProjectGitWorkspacePort } from "../ports/index.js";
import type { ProjectGitHubPublicationGatewayPort } from "../ports/index.js";
import type { ProjectWorkspaceService } from "./project-workspace-service.js";

export interface ProjectGitHubPublicationAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actorId: string;
  readonly correlationId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly readOnly: boolean;
  readonly githubOperations: readonly string[];
  readonly validate: () => Promise<void>;
}
export interface ProjectGitHubPublicationConnection {
  readonly projectId: string;
  readonly version: number;
  readonly status: "connected" | "disconnected";
  readonly repository?: { readonly owner: string; readonly name: string };
  readonly credentialRef?: string;
  readonly vaultVersion?: number;
  readonly defaultBranch?: string;
  readonly authentication?: "githubCli";
  readonly accountId?: string;
  readonly accountLogin?: string;
}
type Connected = ProjectGitHubPublicationConnection & GitHubCredential & {
  readonly status: "connected"; readonly repository: { readonly owner: string; readonly name: string }; readonly defaultBranch: string;
};
interface Origin { readonly workItemId: string; readonly attemptId: string; readonly fence: number; readonly actorId: string }
interface JournalState {
  readonly fingerprint: string;
  readonly invocationKey: string;
  readonly invocationFingerprint: string;
  readonly action: ProjectGitHubPublicationAction;
  readonly settleAfter: string;
  readonly command: ProjectGitHubPublicationCommand;
  readonly origin: Origin;
  readonly phase: "started" | "completed" | "reconciled";
  readonly receipt?: ProjectGitHubPublicationNativeReceipt;
}
interface TargetJournal { readonly aggregateId: string; readonly version: number; readonly states: readonly JournalState[] }

/** Serialize publication per remote branch and journal intent/results so recovery observes an uncertain push before permitting retry. */
export class ProjectGitHubPublicationService {
  readonly #operations = new Map<string, Promise<unknown>>();
  /** Inject admitted workspace state, repository binding and the native publication gateway alongside durable journal storage. */
  constructor(private readonly dependencies: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly digest: (value: string) => string;
    readonly connections: { load(authority: { readonly tenantId: string; readonly projectId: string }): Promise<ProjectGitHubPublicationConnection> };
    readonly workspaces: Pick<ProjectWorkspaceService, "summary" | "candidates">;
    readonly git: Pick<ProjectGitWorkspacePort, "readProject">;
    readonly gateway?: ProjectGitHubPublicationGatewayPort;
  }) {}

  /** Parse the exact publish/reconcile/retry request, authorize it and serialize work against its remote repository/branch target. */
  async execute(action: ProjectGitHubPublicationAction, raw: ProjectGitHubPublicationCommand,
    authority: ProjectGitHubPublicationAuthority, recovery?: ProjectGitHubPublicationRecovery): Promise<ProjectGitHubPublicationReceipt> {
    const command = parseProjectGitHubPublicationCommand(raw);
    if (!["publish", "reconcile", "retry"].includes(action)) throw invalid();
    if (action === "publish" ? recovery !== undefined : recovery === undefined) throw invalid();
    const fence = recovery === undefined ? undefined : parseProjectGitHubPublicationRecovery(recovery);
    await this.authorize(authority);
    const connection = await this.connection(command, authority);
    const aggregateId = `github-publication-target:${this.hash([authority.projectId, connection.repository.owner, connection.repository.name, command.branch])}`;
    return this.exclusive(`${authority.tenantId}:${aggregateId}`, () => this.perform(action, command, connection, aggregateId, authority, fence));
  }

  /** Fence replay and recovery against target history, reserve intent before native dispatch, then persist the observed outcome under the same authority. */
  private async perform(action: ProjectGitHubPublicationAction, command: ProjectGitHubPublicationCommand, connection: Connected,
    aggregateId: string, authority: ProjectGitHubPublicationAuthority, recovery?: ProjectGitHubPublicationRecovery): Promise<ProjectGitHubPublicationReceipt> {
    await this.revalidate(command, connection, authority);
    const journal = await this.journal(aggregateId, authority);
    const fingerprint = this.hash({ ...command, expectedConnectionVersion: null, repository: connection.repository });
    const invocationKey = action === "publish" ? `github-publication:${this.hash([authority.projectId, command.operationId])}:start`
      : `github-publication-recovery:${this.hash([authority.projectId, recovery!.idempotencyKey])}`;
    const invocationFingerprint = this.hash({ action, command, origin: origin(authority), recovery: recovery ?? null });
    const invocation = journal.states.findLast((state) => state.invocationKey === invocationKey);
    if (invocation !== undefined) {
      if (invocation.invocationFingerprint !== invocationFingerprint) throw conflict("GITHUB_PUBLICATION_IDEMPOTENCY_CONFLICT");
      return this.project(invocation, connection, journal.states.lastIndexOf(invocation) + 1, authority.projectId);
    }
    const prior = journal.states.findLast((state) => state.command.operationId === command.operationId);
    const latest = journal.states.at(-1);
    if (prior !== undefined && prior.fingerprint !== fingerprint) throw conflict("GITHUB_PUBLICATION_IDEMPOTENCY_CONFLICT");
    if (action === "publish" && prior !== undefined) {
      this.sameOrigin(prior.origin, authority);
      return this.project(prior, connection, journal.states.lastIndexOf(prior) + 1, authority.projectId);
    }
    if (action !== "publish") {
      if (prior === undefined) throw conflict("GITHUB_PUBLICATION_OPERATION_MISSING");
      if (recovery!.expectedJournalVersion !== journal.version || latest !== prior) throw conflict("GITHUB_PUBLICATION_VERSION_CONFLICT");
      if (action === "retry") {
        this.sameOrigin(prior.origin, authority);
        if (prior.phase !== "reconciled" || prior.receipt?.status !== "notApplied") throw conflict("GITHUB_PUBLICATION_RECONCILIATION_REQUIRED");
      }
    } else if (latest !== undefined && unresolved(latest)) {
      throw conflict("GITHUB_PUBLICATION_RECONCILIATION_REQUIRED");
    }
    if (action === "reconcile" && prior?.receipt !== undefined && ["applied", "alreadyApplied", "conflict"].includes(prior.receipt.status)) {
      return this.project(prior, connection, journal.states.lastIndexOf(prior) + 1, authority.projectId);
    }
    const repositoryPath = await this.source(command, authority, action !== "reconcile");
    if (this.dependencies.gateway === undefined) throw new ProjectGitHubPublicationError("GITHUB_PUBLICATION_UNAVAILABLE", 503);
    await this.revalidate(command, connection, authority);
    const state: JournalState = { fingerprint, invocationKey, invocationFingerprint, action, command, origin: prior?.origin ?? origin(authority), phase: "started",
      settleAfter: action === "reconcile" ? prior!.settleAfter : new Date(this.now() + 210_000).toISOString() };
    // Reserve the remote target before entering native code. Across processes only
    // the writer that appended this fresh intent may perform its side effect.
    const reserved = await this.append(journal, state, invocationKey, authority);
    if (!reserved) {
      const observed = await this.journal(aggregateId, authority);
      const state = observed.states.findLast((entry) => entry.invocationKey === invocationKey);
      if (state === undefined) throw conflict("GITHUB_PUBLICATION_JOURNAL_INVALID");
      return this.project(state, connection, observed.states.lastIndexOf(state) + 1, authority.projectId);
    }
    let receipt: ProjectGitHubPublicationNativeReceipt;
    try {
      await this.revalidate(command, connection, authority);
      if (await this.source(command, authority, action !== "reconcile") !== repositoryPath) throw conflict("GITHUB_PUBLICATION_REPOSITORY_CONFLICT");
      // Native metadata lookup plus Git transport are bounded below 200 seconds.
      // Slow post-reservation checks must not dispatch beyond this durable window.
      if (action !== "reconcile" && this.now() + 200_000 > Date.parse(state.settleAfter)) {
        throw conflict("GITHUB_PUBLICATION_DISPATCH_EXPIRED");
      }
      receipt = parseProjectGitHubPublicationNativeReceipt(await this.dependencies.gateway.execute({
        action: action === "reconcile" ? "observe" : "publish", operationId: command.operationId,
        projectId: authority.projectId, workItemId: authority.workItemId, attemptId: authority.attemptId, fence: authority.fence,
        repositoryId: command.repositoryId, repositoryGeneration: command.repositoryGeneration, repositoryPath,
        commitSha: command.source.commitSha, branch: command.branch, expectedRemoteCommit: command.expectedRemoteCommit,
        expectedDefaultBranch: connection.defaultBranch, repository: connection.repository,
        ...parseGitHubCredential(connection),
      }), command);
      if (action === "reconcile" && receipt.status === "applied") throw invalid();
      if (action !== "reconcile" && receipt.status === "notApplied") throw invalid();
      // A lost broker socket can precede the bounded native operation finishing.
      // Seeing the old ref then is not proof that a late push cannot still apply.
      if (action === "reconcile" && receipt.status === "notApplied" && this.now() < Date.parse(state.settleAfter)) {
        receipt = unknown(command, "GITHUB_PUBLICATION_RECONCILIATION_PENDING");
      }
    } catch { receipt = unknown(command); }
    let stale = false;
    try { await this.revalidate(command, connection, authority); }
    catch { stale = true; receipt = unknown(command, "GITHUB_PUBLICATION_AUTHORITY_CHANGED"); }
    const completed: JournalState = { ...state, phase: action === "reconcile" ? "reconciled" : "completed", receipt };
    try { await this.append({ ...journal, version: journal.version + 1 }, completed, `${invocationKey}:result`, authority); }
    catch { throw conflict("GITHUB_PUBLICATION_OUTCOME_UNKNOWN"); }
    if (stale) throw conflict("GITHUB_PUBLICATION_OUTCOME_UNKNOWN");
    return this.project(completed, connection, journal.version + 2, authority.projectId);
  }

  /** Require valid execution coordinates and an explicit writable repository-publication grant, then reload current authority. */
  private async authorize(authority: ProjectGitHubPublicationAuthority): Promise<void> {
    for (const value of [authority.tenantId, authority.projectId, authority.actorId, authority.workItemId, authority.attemptId]) publicationIdentifier(value);
    publicationVersion(authority.fence, 1);
    if (authority.readOnly || !authority.githubOperations.includes("repositoryPublish")) throw new ProjectGitHubPublicationError("GITHUB_OPERATION_FORBIDDEN", 403);
    await authority.validate();
  }
  /** Require the expected connected repository version and credentials; reject publication to the repository default branch or main/master. */
  private async connection(command: ProjectGitHubPublicationCommand, authority: ProjectGitHubPublicationAuthority): Promise<Connected> {
    const value = await this.dependencies.connections.load(authority);
    if (value.projectId !== authority.projectId || value.status !== "connected" || value.version !== command.expectedConnectionVersion ||
        value.repository === undefined || value.defaultBranch === undefined) {
      throw conflict("GITHUB_PUBLICATION_CONNECTION_CONFLICT");
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/u.test(value.repository.owner) || !/^[a-z0-9_.-]{1,100}$/u.test(value.repository.name) ||
        [".", ".."].includes(value.repository.name) || value.repository.name.endsWith(".git")) throw invalid();
    try { parseGitHubCredential(value); } catch { throw conflict("GITHUB_PUBLICATION_CONNECTION_CONFLICT"); }
    publicationBranch(value.defaultBranch);
    if (["main", "master", value.defaultBranch].some((branch) => branch.toLowerCase() === command.branch.toLowerCase())) throw conflict("GITHUB_PROTECTED_BRANCH");
    return value as Connected;
  }
  /** Recheck both execution authority and the exact connection snapshot around publication boundaries. */
  private async revalidate(command: ProjectGitHubPublicationCommand, expected: Connected, authority: ProjectGitHubPublicationAuthority): Promise<void> {
    await this.authorize(authority);
    const current = await this.connection(command, authority);
    if (canonical(current) !== canonical(expected)) throw conflict("GITHUB_PUBLICATION_CONNECTION_CONFLICT");
  }
  /** Match durable workspace and native repository identity/generation; publishing additionally requires the exact admitted head or submitted candidate. */
  private async source(command: ProjectGitHubPublicationCommand, authority: ProjectGitHubPublicationAuthority, requireSource: boolean): Promise<string> {
    const summary = await this.dependencies.workspaces.summary(authority.projectId, authority.tenantId);
    const binding = await this.dependencies.git.readProject(authority.projectId);
    if (summary === undefined || binding === undefined || binding.projectId !== authority.projectId || summary.projectId !== authority.projectId ||
        summary.repositoryId !== command.repositoryId || binding.repositoryId !== command.repositoryId ||
        summary.repositoryGeneration !== command.repositoryGeneration || binding.repositoryGeneration !== command.repositoryGeneration ||
        binding.integrationRef !== summary.integrationRef || binding.initialCommit !== summary.initialCommit || binding.currentCommit !== summary.headCommit) {
      throw conflict("GITHUB_PUBLICATION_REPOSITORY_CONFLICT");
    }
    if (requireSource) {
      if (command.source.kind === "integrated") {
        if (summary.headCommit !== command.source.commitSha) throw conflict("GITHUB_PUBLICATION_SOURCE_NOT_ADMITTED");
      } else {
        const source = command.source;

        const candidate = (await this.dependencies.workspaces.candidates(authority.projectId, authority.tenantId, { candidateIds: [source.candidateId] })).find((value) =>
          value.candidateId === source.candidateId && value.commitSha === source.commitSha);
        if (candidate === undefined || candidate.projectId !== authority.projectId || candidate.repositoryId !== command.repositoryId ||
            candidate.repositoryGeneration !== command.repositoryGeneration) throw conflict("GITHUB_PUBLICATION_SOURCE_NOT_ADMITTED");
      }
    }
    return binding.repositoryPath;
  }
  /** Load bounded target history and validate every event’s identity and contiguous sequence before recovery decisions. */
  private async journal(aggregateId: string, authority: ProjectGitHubPublicationAuthority): Promise<TargetJournal> {
    const events = await this.dependencies.events.loadAggregate({ tenantId: authority.tenantId, aggregateType: "project_github_publication", aggregateId });
    if (events.length > 9_000) throw conflict("GITHUB_PUBLICATION_JOURNAL_LIMIT");
    const states = events.map((event, index) => this.state(event, index + 1, aggregateId, authority));
    return { aggregateId, version: events.length, states };
  }

  /** Decode a target journal entry only when its scope, command, origin, phase and optional receipt form a valid record. */
  private state(event: CommittedDomainEvent, version: number, aggregateId: string, authority: ProjectGitHubPublicationAuthority): JournalState {
    if (event.schema !== PROJECT_GITHUB_PUBLICATION_SCHEMA || event.tenantId !== authority.tenantId || event.projectFeed?.projectId !== authority.projectId ||
        event.aggregate.type !== "project_github_publication" || event.aggregate.id !== aggregateId || event.aggregate.sequence !== version) throw conflict("GITHUB_PUBLICATION_JOURNAL_INVALID");
    const value = publicationObject(event.payload);
    const command = parseProjectGitHubPublicationCommand(value["command"]);
    const saved = publicationObject(value["origin"]);
    if (typeof value["fingerprint"] !== "string" || !/^[a-f0-9]{64}$/u.test(value["fingerprint"]) ||
        typeof value["invocationFingerprint"] !== "string" || !/^[a-f0-9]{64}$/u.test(value["invocationFingerprint"]) ||
        typeof value["invocationKey"] !== "string" || !/^github-publication(?:-recovery)?:[a-f0-9]{64}(?::start)?$/u.test(value["invocationKey"]) ||
        !["started", "completed", "reconciled"].includes(String(value["phase"])) ||
        !["publish", "reconcile", "retry"].includes(String(value["action"])) ||
        typeof value["settleAfter"] !== "string" || !Number.isFinite(Date.parse(value["settleAfter"])) ||
        (value["phase"] === "started" ? value["receipt"] !== undefined : value["receipt"] === undefined)) throw conflict("GITHUB_PUBLICATION_JOURNAL_INVALID");
    return { fingerprint: value["fingerprint"], invocationKey: value["invocationKey"], invocationFingerprint: value["invocationFingerprint"],
      action: value["action"] as ProjectGitHubPublicationAction, command,
      settleAfter: value["settleAfter"],
      origin: { workItemId: publicationIdentifier(saved["workItemId"]), attemptId: publicationIdentifier(saved["attemptId"]), fence: publicationVersion(saved["fence"], 1), actorId: publicationIdentifier(saved["actorId"]) },
      phase: value["phase"] as JournalState["phase"], ...(value["receipt"] === undefined ? {} : { receipt: parseProjectGitHubPublicationNativeReceipt(value["receipt"], command) }) };
  }
  /** Append at the target journal version and distinguish a fresh reservation from a replay; only the fresh writer may dispatch. */
  private async append(journal: Pick<TargetJournal, "aggregateId" | "version">, state: JournalState, key: string, authority: ProjectGitHubPublicationAuthority): Promise<boolean> {
    const payload = JSON.parse(JSON.stringify(state)) as JsonObject;
    let result;
    try { result = await this.dependencies.events.append({ expectedVersion: journal.version, idempotencyKey: key, idempotencyFingerprint: this.hash(payload),
      event: { id: this.dependencies.ids.nextId(), schema: PROJECT_GITHUB_PUBLICATION_SCHEMA, tenantId: authority.tenantId,
        projectId: authority.projectId, aggregateType: "project_github_publication", aggregateId: journal.aggregateId,
        occurredAt: this.dependencies.clock.now(), actor: { kind: "agent", id: authority.actorId, agentAttemptId: authority.attemptId },
        correlationId: authority.correlationId, classification: ["internal"], payload } }); }
    catch { throw new ProjectGitHubPublicationError("GITHUB_PUBLICATION_JOURNAL_UNAVAILABLE", 503); }
    if (result.status === "idempotencyConflict") throw conflict("GITHUB_PUBLICATION_IDEMPOTENCY_CONFLICT");
    if (result.status === "versionConflict") throw conflict("GITHUB_PUBLICATION_VERSION_CONFLICT");
    return result.status === "appended";
  }

  /** Expose journal coordinates and the native receipt, labeling an intent without a receipt as requiring reconciliation. */
  private project(state: JournalState, connection: Connected, version: number, projectId: string): ProjectGitHubPublicationReceipt {
    const receipt = state.receipt ?? { ...unknown(state.command), status: "reconciliationRequired" as const };
    return { ...receipt, version, projectId, repository: connection.repository };
  }

  /** Require the same Task, attempt, fence and actor before replaying or retrying an originating publication. */
  private sameOrigin(expected: Origin, authority: ProjectGitHubPublicationAuthority): void {
    if (canonical(expected) !== canonical(origin(authority))) throw conflict("GITHUB_PUBLICATION_ATTEMPT_CONFLICT");
  }

  /** Hash canonical command/journal values for stable target, invocation and replay identities. */
  private hash(value: unknown): string { return this.dependencies.digest(canonical(value)); }

  /** Read finite server time for dispatch and late-effect reconciliation windows. */
  private now(): number {
    const value = Date.parse(this.dependencies.clock.now());
    if (!Number.isFinite(value)) throw conflict("GITHUB_PUBLICATION_CLOCK_INVALID");
    return value;
  }

  /** Chain in-process operations per target, allow later work after failure and remove only the settled current queue tail. */
  private exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const prior = this.#operations.get(key) ?? Promise.resolve();
    const operation = prior.catch(() => undefined).then(action);
    this.#operations.set(key, operation);
    void operation.finally(() => { if (this.#operations.get(key) === operation) this.#operations.delete(key); }).catch(() => undefined);
    return operation;
  }
}

/** Capture the execution coordinates that own the original remote effect. */
function origin(authority: ProjectGitHubPublicationAuthority): Origin { return { workItemId: authority.workItemId, attemptId: authority.attemptId, fence: authority.fence, actorId: authority.actorId }; }

/** Treat uncompleted intents and unknown receipts as unresolved target history. */
function unresolved(state: JournalState): boolean { return state.phase === "started" || state.receipt?.status === "unknown"; }

/** Return bounded operation/source coordinates when the actual remote result cannot be established. */
function unknown(command: ProjectGitHubPublicationCommand, reasonCode = "GITHUB_PUBLICATION_OUTCOME_UNKNOWN"): ProjectGitHubPublicationNativeReceipt {
  return { status: "unknown", operationId: command.operationId, commitSha: command.source.commitSha, branch: command.branch, actualRemoteCommit: null, reasonCode };
}

/** Use domain canonicalization so object key order does not change journal fingerprints. */
function canonical(value: unknown): string { return canonicalize(value as CanonicalValue); }

/** Classify malformed publication requests as client errors. */
function invalid(): ProjectGitHubPublicationError { return new ProjectGitHubPublicationError("GITHUB_PUBLICATION_REQUEST_INVALID", 400); }

/** Return a typed publication conflict while preserving the specific failure code. */
function conflict(code: string): ProjectGitHubPublicationError { return new ProjectGitHubPublicationError(code); }
