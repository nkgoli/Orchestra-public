/** Project workspace binding and Git artifact journal. Native adapters own checkouts and Git effects; this service checks recorded repository identity, candidate admission and authority around requested operations. */
import type { CommittedDomainEvent, JsonObject, ProjectGitUpstreamSource, TaskGitContract } from "../domain/index.js";

/** Translate folder drift into a revision conflict and other native read failures into workspace unavailability. */
function folderReadFailure(error: unknown): Error {
  const reason = error instanceof Error && "reasonCode" in error ? error.reasonCode : undefined;
  // ADR-336: a file the view lists without contents says why, as a commit read does.
  if (reason === "PROJECT_GIT_FILE_LIMIT" || reason === "PROJECT_GIT_FILE_HIDDEN" || reason === "PROJECT_GIT_FILE_UNAVAILABLE") {
    return Object.assign(new Error(reason), { statusCode: 409, orchestraReasonCode: reason });
  }
  const code = reason === "PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE" || reason === "PROJECT_GIT_WORKSPACE_CHANGED"
    ? "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" : "PROJECT_WORKSPACE_UNAVAILABLE";
  return Object.assign(new Error(code), { statusCode: code === "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" ? 409 : 404, orchestraReasonCode: code });
}
/**
 * ADR-387: a refused save names its reason. The file changed or is held by another program (409), the path is not one
 * the folder view shows (403), the text is too large or looks like a credential (400), or the disk refused the write
 * (503). The rest read as unavailable. The problem envelope keeps the reason code only on these statuses.
 */
function folderWriteFailure(error: unknown): Error {
  const reason = error instanceof Error && "reasonCode" in error ? error.reasonCode : undefined;
  const refusals: Readonly<Record<string, readonly [string, number]>> = {
    PROJECT_GIT_FILE_CHANGED: ["PROJECT_WORKSPACE_FILE_CHANGED", 409],
    PROJECT_GIT_FILE_BUSY: ["PROJECT_WORKSPACE_FILE_BUSY", 409],
    PROJECT_GIT_FILE_REFUSED: ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
    PROJECT_GIT_PRIVATE_PATH_FORBIDDEN: ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
    PROJECT_GIT_FILE_LINK_FORBIDDEN: ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
    PROJECT_GIT_DIRECTORY_LINK_FORBIDDEN: ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
    PROJECT_GIT_PATH_INVALID: ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
    PROJECT_GIT_FILE_LIMIT: ["PROJECT_WORKSPACE_FILE_TOO_LARGE", 400],
    PROJECT_GIT_FILE_CREDENTIAL: ["PROJECT_WORKSPACE_FILE_CREDENTIAL", 400],
    PROJECT_GIT_FILE_WRITE_FAILED: ["PROJECT_WORKSPACE_FILE_WRITE_FAILED", 503],
  };
  const [code, statusCode] = typeof reason === "string" ? refusals[reason] ?? ["PROJECT_WORKSPACE_UNAVAILABLE", 404] : ["PROJECT_WORKSPACE_UNAVAILABLE", 404];
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
import { isLocalGitBranchName, parseProjectGitUpstreamRefreshCommand, parseProjectGitUpstreamReceipt, parseTaskGitContract,
  taskGitHasTarget } from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";
import { PROJECT_GIT_BRANCH_REVISION_LIMIT } from "../ports/index.js";
import type { TaskGitUpstreamCommitFence } from "./task-git-upstream-authority.js";
import { taskGitUpstreamAuthorityChanged } from "./task-git-upstream-authority.js";
import type {
  AllocateProjectGitWorkspace,
  ProjectGitCommitCandidate,
  ProjectGitCandidateChanges,
  ProjectGitCandidateDiff,
  ProjectGitBranchRevision,
  ProjectGitPublishReceipt,
  ProjectGitTree,
  ProjectGitWorkspaceBinding,
  ProjectGitWorkspacePort,
  ProjectGitUpstreamReceipt,
  ProjectGitUpstreamStatus,
  ProjectFolderFileReceipt,
  ProjectFolderFileWrite,
  ProjectWorkspaceSearchKind,
  ProjectWorkspaceSearchResponse,
  ProjectWorkspaceSearchSite,
} from "../ports/index.js";

/** Host selection is private custody, never a portable project definition. */
export interface ProjectWorkspaceSelectionPort {
  read(selectionId: string, tenantId: string, subjectId: string): {
    readonly mode: "useFolder" | "importFolder"; readonly selectedPath: string;
  };
  select(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly mode: "useFolder" | "importFolder";
    readonly selectedPath: string;
  }): Promise<{ readonly selectionId: string; readonly label: string; readonly mode: "useFolder" | "importFolder";
    readonly inspection?: import("../ports/index.js").ProjectWorkspaceInspection }>;

  claim(selectionId: string, tenantId: string, subjectId: string, projectId: string): {
    readonly mode: "useFolder" | "importFolder";
    readonly selectedPath: string;
  };
}

export interface ProjectWorkspaceAuthority {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly actorId: string;
  readonly correlationId: string;
  readonly classification: readonly string[];
  readonly agentAttemptId?: string;
}

export interface ProjectWorkspaceSummary {
  readonly setupInspection?: import("../ports/index.js").ProjectWorkspaceInspection;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly version: number;
  readonly mode: "managed" | "selected";
  readonly sourceKind: "empty" | "files" | "git";
  readonly integrationRef: string;
  readonly initialCommit: string;
  readonly headCommit: string;
  /** Settings-only reconnect view; headCommit is historical and must not be presented as current. */
  readonly headUnavailableReason?: string;
  readonly upstream: ProjectGitUpstreamStatus & { readonly version: number; readonly latestReceipt?: ProjectGitUpstreamReceipt };
}

const BINDING_SCHEMA = "orchestra.projectWorkspace.bound.v1";

/** ADR-355: the project's code came from a folder that already held files or a Git history when it was opened. */
export type ProjectCodeOrigin = "existingFolder";

/** Where the project's code came from, read from its recorded workspace binding among the events; never the folder or Git (ADR-224). */
export function projectCodeOrigin(events: readonly CommittedDomainEvent[], projectId: string): ProjectCodeOrigin | undefined {
  const sourceKind = projectSourceKind(events, projectId);
  return sourceKind === "files" || sourceKind === "git" ? "existingFolder" : undefined;
}

/** The recorded origin at setup, never a statement about the current checkout or HEAD. */
export function projectSourceKind(events: readonly CommittedDomainEvent[], projectId: string): ProjectWorkspaceSummary["sourceKind"] | undefined {
  const binding = events.find((event) => event.schema === BINDING_SCHEMA && event.aggregate.type === "project_workspace" && event.aggregate.id === projectId);
  const summary: unknown = binding?.payload["summary"];
  const sourceKind = typeof summary === "object" && summary !== null && "sourceKind" in summary ? summary.sourceKind : undefined;
  return sourceKind === "empty" || sourceKind === "files" || sourceKind === "git" ? sourceKind : undefined;
}
const CANDIDATE_SCHEMA = "orchestra.projectGit.candidateSealed.v1";
const PUBLICATION_SCHEMA = "orchestra.projectGit.publication.v1";
const UPSTREAM_SCHEMA = "orchestra.projectGit.upstreamRefreshed.v1";
const UPSTREAM_CONNECTION_SCHEMA = "orchestra.projectGit.upstreamConnection.v1";

/** FR-GIT-001–004: coordinate explicit workspace setup, revision access and Task-bound Git submissions with native custody. */
export class ProjectWorkspaceService {
  /** Inject native Git custody, private folder selections and authoritative candidate-submission checks alongside journal persistence. */
  constructor(private readonly dependencies: {
    readonly events: EventStorePort;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly git: ProjectGitWorkspacePort;
    readonly selections: ProjectWorkspaceSelectionPort;
    readonly digest: (value: string) => string;
    readonly candidateAccepted: (candidate: ProjectGitCommitCandidate, workItemVersion?: number) => Promise<boolean>;
    readonly candidateSubmitted?: (candidate: ProjectGitCommitCandidate, workItemVersion: number) => Promise<boolean>;
  }) {}

  /** Resolve a selected existing folder to one of the caller’s known projects through the native custody adapter. */
  async findSelectedProject(selectionId: string, projectIds: readonly string[], authority: ProjectWorkspaceAuthority): Promise<string | undefined> {
    const selection = this.dependencies.selections.read(selectionId, authority.tenantId, authority.subjectId);
    if (selection.mode !== "useFolder") throw failure("PROJECT_WORKSPACE_SELECTION_INVALID");
    if (this.dependencies.git.findProjectForFolder === undefined) throw unavailable();
    return this.dependencies.git.findProjectForFolder(projectIds, selection.selectedPath);
  }

  /** Expose a workspace label only after confirming a tenant-scoped project binding. */
  async folder(projectId: string, tenantId: string): Promise<{ readonly label: string }> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.readProjectFolder === undefined) throw unavailable();
    const folder = await this.dependencies.git.readProjectFolder(projectId);
    if (folder === undefined) throw unavailable();
    return { label: folder.mode === "managed" ? "Orchestra workspace" : folder.label };
  }

  /** Claim the chosen folder or prepare an empty managed workspace, then journal its binding; repeated setup must use the same selection. */
  async configure(projectId: string, selectionId: string | undefined, authority: ProjectWorkspaceAuthority,
    onProgress?: (progress: import("../ports/index.js").ProjectWorkspacePreparationProgress) => void): Promise<ProjectWorkspaceSummary> {
    const existing = await this.bindingEvent(projectId, authority.tenantId);
    if (existing !== undefined) {
      if (existing.payload["selectionId"] !== (selectionId ?? null)) throw failure("PROJECT_WORKSPACE_ALREADY_BOUND");
      return (await this.summary(projectId, authority.tenantId))!;
    }
    const selection = selectionId === undefined ? undefined : this.dependencies.selections.claim(
      selectionId, authority.tenantId, authority.subjectId, projectId,
    );
    const binding = await this.dependencies.git.prepareProject({
      projectId,
      repositoryId: `repository:${projectId}`,
      repositoryGeneration: 1,
      sourceKind: selection === undefined ? "empty" : "auto",
      ...(selection === undefined ? {} : {
        sourceRoot: selection.selectedPath,
        workspaceRoot: selection.selectedPath,
        ...(selection.mode === "importFolder" ? { workspaceSelectionMode: selection.mode } : {}),
      }),
    }, onProgress);
    const summary = await this.publicBinding(binding, authority.tenantId);
    await this.append({
      schema: BINDING_SCHEMA, aggregateType: "project_workspace", aggregateId: projectId,
      projectId, version: 0, key: `project-workspace:${projectId}`,
      payload: { selectionId: selectionId ?? null, summary: json(summary) }, authority,
    });
    return summary;
  }

  /** Compare native repository custody with the recorded identity/generation and return its current bound head. */
  async summary(projectId: string, tenantId: string): Promise<ProjectWorkspaceSummary | undefined> {
    const binding = await this.#observedBinding(projectId, tenantId);
    return binding === undefined ? undefined : this.publicBinding(binding, tenantId);
  }

  /** Read the Git coordinates needed to file a Task without expanding the upstream or candidate catalogue. */
  async taskBase(projectId: string, tenantId: string): Promise<Pick<ProjectWorkspaceSummary,
    "repositoryId" | "repositoryGeneration" | "integrationRef" | "headCommit"> | undefined> {
    const binding = await this.#observedBinding(projectId, tenantId);
    if (binding === undefined) return undefined;
    const { repositoryId, repositoryGeneration, integrationRef, currentCommit } = binding;
    return { repositoryId, repositoryGeneration, integrationRef, headCommit: currentCommit };
  }

  async #observedBinding(projectId: string, tenantId: string): Promise<ProjectGitWorkspaceBinding | undefined> {
    const event = await this.bindingEvent(projectId, tenantId);
    if (event === undefined) return undefined;
    const binding = await this.dependencies.git.readProject(projectId);
    if (binding === undefined) throw failure("PROJECT_WORKSPACE_CUSTODY_MISSING");
    const saved = event.payload["summary"] as unknown as ProjectWorkspaceSummary;
    if (binding.repositoryId !== saved.repositoryId || binding.repositoryGeneration !== saved.repositoryGeneration ||
        binding.integrationRef !== saved.integrationRef || binding.initialCommit !== saved.initialCommit) {
      throw failure("PROJECT_WORKSPACE_CUSTODY_CONFLICT");
    }
    return binding;
  }

  /** Keep exact reconnect coordinates available without substituting a current head. */
  async sourceStatus(projectId: string, tenantId: string): Promise<ProjectWorkspaceSummary | undefined> {
    try { return await this.summary(projectId, tenantId); }
    catch (error) {
      const reason = error instanceof Error && "reasonCode" in error ? error.reasonCode : undefined;
      if (typeof reason !== "string" || !/^PROJECT_GIT_[A-Z_]+$/u.test(reason)) throw error;
      const event = await this.bindingEvent(projectId, tenantId);
      if (event === undefined) throw error;
      const saved = event.payload["summary"] as unknown as ProjectWorkspaceSummary;
      return { ...saved, headUnavailableReason: reason, upstream: await this.upstreamProjection(projectId, tenantId) };
    }
  }

  /** Journal intent before reconnecting the selected source folder, then record completion against the same repository generation. */
  async connectUpstream(projectId: string, input: { readonly selectionId: string; readonly repositoryId: string;
    readonly repositoryGeneration: number }, authority: ProjectWorkspaceAuthority): Promise<ProjectWorkspaceSummary> {
    const binding = await this.sourceStatus(projectId, authority.tenantId);
    if (binding === undefined || binding.repositoryId !== input.repositoryId ||
      binding.repositoryGeneration !== input.repositoryGeneration) throw failure("PROJECT_GIT_REPOSITORY_BINDING_CONFLICT");
    if (binding.sourceKind !== "git") throw failure("PROJECT_GIT_UPSTREAM_NOT_APPLICABLE");
    const connection = await this.upstreamConnection(projectId, authority.tenantId);
    if (connection === undefined && binding.upstream.status !== "missing") throw failure("PROJECT_GIT_UPSTREAM_ALREADY_BOUND");
    const selection = this.dependencies.selections.claim(input.selectionId, authority.tenantId, authority.subjectId, projectId);
    if (selection.mode !== "importFolder") throw failure("PROJECT_GIT_UPSTREAM_SELECTION_INVALID");
    const coordinate = { repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration };
    if (connection === undefined) await this.append({ schema: UPSTREAM_CONNECTION_SCHEMA, aggregateType: "project_git_upstream_connection",
      aggregateId: projectId, projectId, version: 0, key: `git-upstream-connect-intent:${projectId}`,
      payload: { phase: "intent", ...coordinate }, authority });
    else if (connection.payload["repositoryId"] !== coordinate.repositoryId ||
      connection.payload["repositoryGeneration"] !== coordinate.repositoryGeneration) throw failure("PROJECT_GIT_UPSTREAM_CONNECTION_CONFLICT");
    await this.dependencies.git.connectUpstream({ projectId, repositoryId: binding.repositoryId,
      repositoryGeneration: binding.repositoryGeneration, sourceRoot: selection.selectedPath });
    await this.append({ schema: UPSTREAM_CONNECTION_SCHEMA, aggregateType: "project_git_upstream_connection",
      aggregateId: projectId, projectId, version: 1, key: `git-upstream-connect-completed:${projectId}`,
      payload: { phase: "completed", ...coordinate }, authority });
    return (await this.summary(projectId, authority.tenantId))!;
  }

  /** The Lead chooses the advertised exact local ref and commit. No fetch, Task or integration is inferred. */
  async refreshUpstream(projectId: string, input: { readonly repositoryId: string; readonly repositoryGeneration: number;
    readonly sourceRef: string; readonly expectedSourceCommit: string; readonly expectedSourceVersion: number; readonly refreshKey: string },
    authority: ProjectWorkspaceAuthority, validate: () => Promise<void>, taskFence?: TaskGitUpstreamCommitFence): Promise<ProjectGitUpstreamReceipt> {
    await validate();
    input = parseProjectGitUpstreamRefreshCommand(input);
    if (taskFence !== undefined) {
      if (JSON.stringify(taskFence.command) !== JSON.stringify(input)) throw failure("PROJECT_GIT_UPSTREAM_TASK_SCOPE_MISMATCH");
      if (this.dependencies.events.appendWithPreconditions === undefined) throw failure("PROJECT_GIT_UPSTREAM_TASK_FENCE_UNAVAILABLE");
    }
    const binding = await this.summary(projectId, authority.tenantId);
    if (binding === undefined || binding.repositoryId !== input.repositoryId ||
      binding.repositoryGeneration !== input.repositoryGeneration) throw failure("PROJECT_GIT_REPOSITORY_BINDING_CONFLICT");
    const events = await this.upstreamEvents(projectId, authority.tenantId);
    const previous = events.find((event) => event.payload["refreshKey"] === input.refreshKey);
    if (previous !== undefined) {
      if (JSON.stringify(previous.payload["request"]) !== JSON.stringify(input)) throw failure("PROJECT_GIT_UPSTREAM_IDEMPOTENCY_CONFLICT");
      const receipt = await this.committedUpstreamReceipt(projectId, previous);
      if (taskFence !== undefined) {
        await validate();
        await this.append({ schema: UPSTREAM_SCHEMA, aggregateType: "project_git_upstream", aggregateId: projectId,
          projectId, version: input.expectedSourceVersion, key: `git-upstream-refresh:${receipt.receiptId}`,
          payload: { refreshKey: input.refreshKey, request: json(input), receipt: json(receipt) }, authority, taskFence });
      }
      return receipt;
    }
    if (events.length !== input.expectedSourceVersion) throw failure("PROJECT_GIT_UPSTREAM_VERSION_CONFLICT");
    if (events.length >= 1000) throw failure("PROJECT_GIT_UPSTREAM_RECEIPT_LIMIT");
    if (binding.upstream.status === "missing" || binding.upstream.status === "notApplicable") throw failure("PROJECT_GIT_UPSTREAM_NOT_CONNECTED");
    const receiptId = `git-upstream:${this.dependencies.digest(`${projectId}\0${input.refreshKey}`)}`;
    await validate();
    const receipt = await this.dependencies.git.refreshUpstream({ projectId, receiptId, sourceRef: input.sourceRef,
      expectedSourceCommit: input.expectedSourceCommit, sourceVersion: input.expectedSourceVersion + 1 });
    await validate();
    await this.append({ schema: UPSTREAM_SCHEMA, aggregateType: "project_git_upstream", aggregateId: projectId,
      projectId, version: input.expectedSourceVersion, key: `git-upstream-refresh:${receiptId}`,
      payload: { refreshKey: input.refreshKey, request: json(input), receipt: json(receipt) }, authority, ...(taskFence === undefined ? {} : { taskFence }) });
    return receipt;
  }

  /** Expose only native candidates whose exact metadata also exists in the tenant’s committed candidate journal. */
  async candidates(projectId: string, tenantId: string,
    selection?: Parameters<ProjectGitWorkspacePort["listCandidates"]>[1]): Promise<readonly ProjectGitCommitCandidate[]> {
    if (await this.bindingEvent(projectId, tenantId) === undefined) return [];
    const observed = await this.dependencies.git.listCandidates(projectId, selection);
    const committed = await Promise.all(observed.map(async (candidate) => {
      const events = await this.dependencies.events.loadAggregate({
        tenantId, aggregateType: "project_git_candidate", aggregateId: candidate.candidateId, limit: 1,
      });
      const saved = events[0]?.payload["candidate"];
      return saved !== undefined && JSON.stringify(saved) === JSON.stringify(candidate) ? candidate : undefined;
    }));
    return committed.filter((candidate): candidate is ProjectGitCommitCandidate => candidate !== undefined);
  }

  /** Only journal-authorized snapshots are browsable; private in-progress branches are never enumerated. */
  async branches(projectId: string, tenantId: string): Promise<{ readonly branches: readonly ProjectGitBranchRevision[] }> {
    const binding = await this.summary(projectId, tenantId);
    if (binding === undefined) throw unavailable();
    const name = binding.integrationRef.startsWith("refs/heads/") ? binding.integrationRef.slice("refs/heads/".length) : "";
    if (!isLocalGitBranchName(name)) throw failure("PROJECT_WORKSPACE_CUSTODY_CONFLICT");
    const candidates = await this.candidates(projectId, tenantId);
    const upstream = await this.upstreamEvents(projectId, tenantId);
    if (1 + candidates.length + upstream.length > PROJECT_GIT_BRANCH_REVISION_LIMIT) throw failure("PROJECT_GIT_BRANCH_REVISION_LIMIT");
    const revisions: ProjectGitBranchRevision[] = [{ name, commitSha: binding.headCommit, kind: "integrated" }];
    for (const candidate of candidates) {
      if (!isLocalGitBranchName(candidate.branch) || candidate.projectId !== projectId ||
        candidate.repositoryId !== binding.repositoryId || candidate.repositoryGeneration !== binding.repositoryGeneration) {
        throw failure("PROJECT_GIT_CANDIDATE_CUSTODY_CONFLICT");
      }
      revisions.push({ name: candidate.branch, commitSha: candidate.commitSha, kind: "candidate" });
    }
    for (const event of upstream) {
      const receipt = await this.committedUpstreamReceipt(projectId, event);
      if (receipt.repositoryId !== binding.repositoryId || receipt.repositoryGeneration !== binding.repositoryGeneration) {
        throw failure("PROJECT_GIT_UPSTREAM_CUSTODY_CONFLICT");
      }
      revisions.push({ name: receipt.sourceRef, commitSha: receipt.commitSha, kind: "source" });
    }
    // Distinct SHAs under the same name remain distinct historical observations.
    const unique = new Map(revisions.map((revision) => [JSON.stringify([revision.kind, revision.name, revision.commitSha]), revision]));
    const order = { integrated: 0, candidate: 1, source: 2 };
    return { branches: [...unique.values()].sort((left, right) => order[left.kind] - order[right.kind] ||
      lexical(left.name, right.name) || lexical(left.commitSha, right.commitSha)) };
  }

  /** Admit the requested repository revision before asking native Git for its tree. */
  async readTree(projectId: string, tenantId: string, commit?: string, prefix?: string): Promise<ProjectGitTree> {
    const revision = await this.readableRevision(projectId, tenantId, commit);
    return this.dependencies.git.readTree(projectId, revision.commitSha, prefix, revision.source);
  }

  /** Read a file only from an admitted repository revision and its optional upstream receipt. */
  async readFile(projectId: string, tenantId: string, commit: string, path: string): Promise<Uint8Array> {
    const revision = await this.readableRevision(projectId, tenantId, commit);
    return this.dependencies.git.readFile(projectId, revision.commitSha, path, revision.source);
  }

  /** Read the bound live folder through the optional native adapter, preserving revision-change conflicts. */
  async readFolderTree(projectId: string, tenantId: string, revision?: string, prefix?: string): Promise<ProjectGitTree> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.readFolderTree === undefined) throw unavailable();
    try { return await this.dependencies.git.readFolderTree(projectId, revision, prefix); }
    catch (error) { throw folderReadFailure(error); }
  }

  /** Read a file from the bound folder at the requested revision, mapping native failures to stable workspace outcomes. */
  async readFolderFile(projectId: string, tenantId: string, revision: string, path: string): Promise<Uint8Array> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.readFolderFile === undefined) throw unavailable();
    try { return await this.dependencies.git.readFolderFile(projectId, revision, path); }
    catch (error) { throw folderReadFailure(error); }
  }

  /** ADR-387: one current file of the bound folder as it is now, under the folder view's rules. */
  async readCurrentFolderFile(projectId: string, tenantId: string, path: string): Promise<Uint8Array> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.readCurrentFolderFile === undefined) throw unavailable();
    try { return await this.dependencies.git.readCurrentFolderFile(projectId, path); }
    catch (error) { throw folderReadFailure(error); }
  }

  /** ADR-387: the human's save of one current file, fenced by the bytes they opened. Nothing is journaled: the folder owns its files. */
  async writeFolderFile(projectId: string, tenantId: string, input: ProjectFolderFileWrite): Promise<ProjectFolderFileReceipt> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.writeFolderFile === undefined) throw unavailable();
    try { return await this.dependencies.git.writeFolderFile(projectId, input); }
    catch (error) { throw folderWriteFailure(error); }
  }

  /** ADR-387: the human's deletion of one current file under the same fence. */
  async deleteFolderFile(projectId: string, tenantId: string, input: { readonly path: string; readonly expectedSha256: string }): Promise<{ readonly path: string }> {
    if (await this.bindingEvent(projectId, tenantId) === undefined || this.dependencies.git.deleteFolderFile === undefined) throw unavailable();
    try { return await this.dependencies.git.deleteFolderFile(projectId, input); }
    catch (error) { throw folderWriteFailure(error); }
  }

  /** Search the current bound folder when supported by the native adapter. */
  async searchFolder(projectId: string, tenantId: string, kind: ProjectWorkspaceSearchKind, query: string, site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse> {
    const git = this.dependencies.git;
    if (await this.bindingEvent(projectId, tenantId) === undefined || git.searchFolder === undefined) throw unavailable();
    try { return await (site === undefined ? git.searchFolder(projectId, kind, query) : git.searchFolder(projectId, kind, query, site)); }
    catch (error) { throw folderReadFailure(error); }
  }

  /** Search only an admitted immutable revision, forwarding upstream receipt coordinates when required. */
  async searchRevision(projectId: string, tenantId: string, commit: string, kind: ProjectWorkspaceSearchKind, query: string,
    site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse> {
    const revision = await this.readableRevision(projectId, tenantId, commit);
    if (this.dependencies.git.searchRevision === undefined) throw unavailable();
    return site === undefined ? this.dependencies.git.searchRevision(projectId, revision.commitSha, kind, query, revision.source)
      : this.dependencies.git.searchRevision(projectId, revision.commitSha, kind, query, revision.source, site);
  }

  /** Resolve the head, initial commit, native repository revision, committed candidate or verified upstream receipt; reject other commits. */
  private async readableRevision(projectId: string, tenantId: string, commit?: string): Promise<{
    readonly commitSha: string; readonly source?: ProjectGitUpstreamSource;
  }> {
    const saved = commit === undefined ? undefined : await this.bindingEvent(projectId, tenantId);
    const binding = commit === undefined ? await this.summary(projectId, tenantId)
      : saved?.payload["summary"] as unknown as ProjectWorkspaceSummary | undefined;
    if (binding === undefined) throw unavailable();
    const commitSha = commit ?? binding.headCommit;
    if (commitSha === binding.headCommit || commitSha === binding.initialCommit) return { commitSha };
    if (await this.dependencies.git.isRepositoryRevision?.(projectId, commitSha)) return { commitSha };
    if ((await this.candidates(projectId, tenantId, { commitSha })).some((candidate) => candidate.commitSha === commitSha)) return { commitSha };

    const event = (await this.upstreamEvents(projectId, tenantId)).find((event) =>
      (event.payload["receipt"] as unknown as ProjectGitUpstreamReceipt)?.commitSha === commitSha);
    if (event !== undefined) {
      const receipt = await this.committedUpstreamReceipt(projectId, event);
      if (receipt.repositoryId !== binding.repositoryId || receipt.repositoryGeneration !== binding.repositoryGeneration) {
        throw failure("PROJECT_GIT_UPSTREAM_CUSTODY_CONFLICT");
      }
      return { commitSha, source: { receiptId: receipt.receiptId, commitSha } };
    }
    throw failure("PROJECT_GIT_REVISION_UNAVAILABLE");
  }

  /** Require matching journal/native candidate custody before projecting changed-file metadata. */
  async candidateChanges(projectId: string, candidateId: string, tenantId: string): Promise<ProjectGitCandidateChanges> {
    await this.readableCandidate(projectId, candidateId, tenantId);
    return this.dependencies.git.readCandidateChanges(projectId, candidateId);
  }

  /** Read history rooted at an admitted revision with optional path filtering and pagination. */
  async history(projectId: string, tenantId: string, revision?: string, path?: string, offset = 0) {
    const admitted = await this.readableRevision(projectId, tenantId, revision);
    if (this.dependencies.git.readHistory === undefined) throw unavailable();
    return this.dependencies.git.readHistory(projectId, admitted.commitSha, path, offset, admitted.source);
  }

  /** Request a commit diff within the admitted history root, leaving ancestry checks to native Git. */
  async historyDiff(projectId: string, tenantId: string, revision: string, commit: string, path?: string) {
    const admitted = await this.readableRevision(projectId, tenantId, revision);
    if (this.dependencies.git.readHistoryDiff === undefined) throw unavailable();
    return this.dependencies.git.readHistoryDiff(projectId, admitted.commitSha, commit, path, admitted.source);
  }

  /** Require an admitted candidate before reading its optional file-specific diff. */
  async candidateDiff(projectId: string, candidateId: string, tenantId: string, path?: string): Promise<ProjectGitCandidateDiff> {
    await this.readableCandidate(projectId, candidateId, tenantId);
    return this.dependencies.git.readCandidateDiff(projectId, candidateId, path);
  }

  /** Private custody alone is not a committed project artifact or a tenant grant. */
  async readableCandidate(projectId: string, candidateId: string, tenantId: string): Promise<ProjectGitCommitCandidate> {
    const bound = await this.bindingEvent(projectId, tenantId);
    const binding = bound?.payload["summary"] as unknown as ProjectWorkspaceSummary | undefined;
    const events = binding === undefined ? [] : await this.dependencies.events.loadAggregate({
      tenantId, aggregateType: "project_git_candidate", aggregateId: candidateId, limit: 1,
    });
    const event = events[0];
    const saved = event?.payload["candidate"] as unknown as ProjectGitCommitCandidate | undefined;
    if (binding === undefined || event?.schema !== CANDIDATE_SCHEMA || event.projectFeed?.projectId !== projectId ||
        saved?.candidateId !== candidateId || saved.projectId !== projectId ||
        saved.repositoryId !== binding.repositoryId || saved.repositoryGeneration !== binding.repositoryGeneration) {
      throw Object.assign(new Error("PROJECT_GIT_CANDIDATE_UNAVAILABLE"), { statusCode: 404, orchestraReasonCode: "PROJECT_GIT_CANDIDATE_UNAVAILABLE" });
    }
    const observed = await this.dependencies.git.readCandidate(projectId, candidateId);
    if (observed === undefined || JSON.stringify(saved) !== JSON.stringify(observed)) {
      throw failure("PROJECT_GIT_CANDIDATE_CUSTODY_CONFLICT");
    }
    return saved;
  }

  /** No inferred default base for a Git Task: the exact Manager packet is required. */
  async validateContract(projectId: string, git: TaskGitContract, tenantId: string): Promise<void> {
    git = parseTaskGitContract(git);
    const hasTarget = taskGitHasTarget(git);
    // Existing committed work remains submittable if the source is temporarily
    // unavailable. Only publication requires an observation of today's target.
    const legacyPublication = git.operation === "integration";
    const saved = legacyPublication ? undefined : await this.bindingEvent(projectId, tenantId);
    const binding = legacyPublication ? await this.summary(projectId, tenantId)
      : saved?.payload["summary"] as unknown as ProjectWorkspaceSummary | undefined;
    if (binding === undefined || binding.repositoryId !== git.repositoryId ||
        binding.repositoryGeneration !== git.repositoryGeneration) throw failure("PROJECT_GIT_REPOSITORY_BINDING_CONFLICT");
    // A Task's contract names its inputs. Unrelated results are not admission prerequisites;
    // a large project must not spawn native Git checks for its whole history on every report.
    const candidateIds = [...(git.sourceCandidates ?? []).map(candidate => candidate.candidateId),
      ...(git.baseCandidate === undefined ? [] : [git.baseCandidate.candidateId])];
    const candidates = candidateIds.length === 0 ? [] : await this.candidates(projectId, tenantId, { candidateIds });
    if (hasTarget) {
      if (git.targetRef !== binding.integrationRef || git.operation === "integration" &&
          (git.expectedTargetCommit !== binding.headCommit || git.baseCommit !== binding.headCommit)) {
        throw failure("PROJECT_GIT_TARGET_CONFLICT");
      }
      for (const selected of git.sourceCandidates ?? []) {
        const candidate = candidates.find((candidate) => candidate.candidateId === selected.candidateId && candidate.commitSha === selected.commitSha);
        if (candidate === undefined) {
          throw failure("PROJECT_GIT_CANDIDATE_NOT_SUBMITTED");
        }
      }
      await this.validateUpstreamSelection(projectId, git, tenantId);
    } else if (git.sourceCandidates !== undefined) {
      // ADR-285: a merging Task names exact submitted results to combine.
      for (const selected of git.sourceCandidates) {
        if (!candidates.some((candidate) => candidate.candidateId === selected.candidateId && candidate.commitSha === selected.commitSha)) {
          throw failure("PROJECT_GIT_CANDIDATE_NOT_SUBMITTED");
        }
      }
    } else if (git.baseCandidate !== undefined) {
      const candidate = candidates.find((entry) => entry.candidateId === git.baseCandidate!.candidateId && entry.commitSha === git.baseCommit);
      if (candidate === undefined || !await this.dependencies.candidateSubmitted?.(candidate, git.baseCandidate.workItemVersion)) {
        throw failure("PROJECT_GIT_BASE_NOT_SUBMITTED");
      }
    } else if (git.baseCommit !== binding.headCommit &&
        !await this.dependencies.git.isRepositoryRevision?.(projectId, git.baseCommit)) {
      const candidate = (await this.candidates(projectId, tenantId, { commitSha: git.baseCommit }))
        .find((candidate) => candidate.commitSha === git.baseCommit);
      if (candidate === undefined) throw failure("PROJECT_GIT_BASE_NOT_SUBMITTED");
    }
  }

  /** Revalidate Task authority around native sealing and journal the exact candidate; already-issued integration contracts retain their explicit publication path. */
  async prepareSubmission(input: AllocateProjectGitWorkspace & {
    readonly repositoryChanges?: import("../domain/index.js").TaskRepositoryChanges;
    readonly reviewedAssets?: readonly import("../domain/index.js").ReviewedAssetBinding[];
    readonly workspace: string;
    readonly allowedOutputRoot?: string;
    readonly authority: ProjectWorkspaceAuthority;
    /** Reload typed Task/assignment authority immediately before every external effect. */
    readonly validate: () => Promise<void>;
  }): Promise<ProjectGitCommitCandidate> {
    await input.validate();

    const prior = (await this.candidates(input.projectId, input.authority.tenantId, {
      workItemId: input.workItemId, attemptId: input.attemptId, fence: input.fence,
    })).find((candidate) =>
      candidate.workItemId === input.workItemId && candidate.agentId === input.agentId &&
      candidate.attemptId === input.attemptId && candidate.fence === input.fence);
    if (prior === undefined) await this.validateContract(input.projectId, input.git, input.authority.tenantId);
    else if (JSON.stringify(parseTaskGitContract(prior.git)) !== JSON.stringify(parseTaskGitContract(input.git))) {
      throw failure("PROJECT_GIT_SUBMISSION_CONFLICT");
    }
    await input.validate();
    const candidate = await this.dependencies.git.seal({
      ...(input.repositoryChanges === undefined ? {} : { repositoryChanges: input.repositoryChanges }),
      ...(input.reviewedAssets === undefined ? {} : { reviewedAssets: input.reviewedAssets }),
      projectId: input.projectId, workItemId: input.workItemId, agentId: input.agentId,
      attemptId: input.attemptId, fence: input.fence, git: input.git, workspace: input.workspace,
      ...(input.allowedOutputRoot === undefined ? {} : { allowedOutputRoot: input.allowedOutputRoot }),
    });
    // A Git candidate is preparation, not a committed Task submission. The live owner's
    // work may be repaired before durable delivery; keep each selected commit immutable.
    // Legacy integration can publish here, so its first candidate still fences that effect.
    if (input.git.operation === "integration" && prior !== undefined && prior.candidateId !== candidate.candidateId) {
      throw failure("PROJECT_GIT_SUBMISSION_CONFLICT");
    }
    await input.validate();
    await this.append({
      schema: CANDIDATE_SCHEMA, aggregateType: "project_git_candidate", aggregateId: candidate.candidateId,
      projectId: input.projectId, version: 0, key: `git-candidate:${candidate.candidateId}`,
      payload: { candidate: json(candidate) }, authority: input.authority,
      agentAttemptId: input.attemptId,
    });
    // Current work reports the owner's native Git result. Preserve the execution
    // of already-issued legacy publication contracts without imposing it on new Tasks.
    if (input.git.operation === "integration") await this.publish(candidate, input.authority, input.validate);
    return candidate;
  }

  /** Execute or reconcile the same journaled local integration intent, preserving target/source fences and surfacing uncertain native outcomes. */
  private async publish(candidate: ProjectGitCommitCandidate, authority: ProjectWorkspaceAuthority, validate: () => Promise<void>): Promise<void> {
    const request = {
      projectId: candidate.projectId, candidateId: candidate.candidateId,
      targetRef: candidate.git.targetRef!, expectedTargetCommit: candidate.git.expectedTargetCommit!,
    };
    const aggregateId = candidate.candidateId;
    const existing = await this.dependencies.events.loadAggregate({
      tenantId: authority.tenantId, aggregateType: "project_git_publication", aggregateId,
    });
    const completed = existing.find((event) => event.payload["phase"] === "completed");
    if (completed !== undefined) {
      const receipt = completed.payload["receipt"] as unknown as ProjectGitPublishReceipt;
      if (receipt.status === "conflict") throw failure("PROJECT_GIT_TARGET_CONFLICT");
      return;
    }
    if (existing.length === 0) {
      await validate();
      await this.append({
        schema: PUBLICATION_SCHEMA, aggregateType: "project_git_publication", aggregateId,
        projectId: candidate.projectId, version: 0, key: `git-publication-intent:${candidate.candidateId}`,
        payload: { phase: "intent", request: json(request), candidate: json(candidate) }, authority,
        agentAttemptId: candidate.attemptId,
      });
    } else if (JSON.stringify(existing[0]!.payload["request"]) !== JSON.stringify(request)) {
      throw failure("PROJECT_GIT_PUBLICATION_INTENT_CONFLICT");
    }
    // A replay reconciles this same intent; it cannot pick a new commit or target.
    await validate();
    for (const selected of candidate.git.sourceCandidates ?? []) {

      const source = (await this.candidates(candidate.projectId, authority.tenantId, { candidateIds: [selected.candidateId] })).find((entry) =>
        entry.candidateId === selected.candidateId && entry.commitSha === selected.commitSha);
      if (source === undefined) throw failure("PROJECT_GIT_CANDIDATE_NOT_SUBMITTED");
    }
    await this.validateUpstreamSelection(candidate.projectId, candidate.git, authority.tenantId);
    await validate();
    let receipt: ProjectGitPublishReceipt;
    try { receipt = await this.dependencies.git.publish(request, validate); }
    catch (error) {
      const reason = error instanceof Error && "reasonCode" in error ? error.reasonCode : undefined;
      if (typeof reason === "string" && /^PROJECT_GIT_WORKSPACE_[A-Z_]+$/u.test(reason)) throw failure(reason);
      throw failure("PROJECT_GIT_PUBLICATION_OUTCOME_UNKNOWN");
    }
    // Reconciliation and the original successful CAS describe one durable fact.
    // Their observation spelling must not create competing idempotency payloads.
    if (receipt.status === "alreadyApplied") receipt = { ...receipt, status: "applied" };
    await this.append({
      schema: PUBLICATION_SCHEMA, aggregateType: "project_git_publication", aggregateId,
      projectId: candidate.projectId, version: 1, key: `git-publication-receipt:${candidate.candidateId}`,
      payload: { phase: "completed", receipt: json(receipt) }, authority,
      agentAttemptId: candidate.attemptId,
    });
    if (receipt.status === "conflict") throw failure("PROJECT_GIT_TARGET_CONFLICT");
  }

  /** Read the latest tenant-scoped workspace binding event. */
  private async bindingEvent(projectId: string, tenantId: string): Promise<CommittedDomainEvent | undefined> {
    return (await this.dependencies.events.loadAggregate({
      tenantId, aggregateType: "project_workspace", aggregateId: projectId, limit: 1,
    }))[0];
  }

  /** Read bounded upstream-receipt history and require its schema and project attribution. */
  private async upstreamEvents(projectId: string, tenantId: string): Promise<readonly CommittedDomainEvent[]> {
    const events = await this.dependencies.events.loadAggregate({ tenantId, aggregateType: "project_git_upstream", aggregateId: projectId, limit: 1001 });
    if (events.length > 1000) throw failure("PROJECT_GIT_UPSTREAM_RECEIPT_LIMIT");
    if (events.some((event) => event.schema !== UPSTREAM_SCHEMA || event.projectFeed?.projectId !== projectId)) throw failure("PROJECT_GIT_UPSTREAM_JOURNAL_CONFLICT");
    return events;
  }

  /** Decode the latest reconnect intent/completion marker for the same project. */
  private async upstreamConnection(projectId: string, tenantId: string): Promise<CommittedDomainEvent | undefined> {

    const latest = (await this.dependencies.events.loadAggregate({ tenantId, aggregateType: "project_git_upstream_connection", aggregateId: projectId, limit: 1 }))[0];
    if (latest !== undefined && (latest.schema !== UPSTREAM_CONNECTION_SCHEMA || latest.projectFeed?.projectId !== projectId ||
      (latest.payload["phase"] !== "intent" && latest.payload["phase"] !== "completed"))) throw failure("PROJECT_GIT_UPSTREAM_CONNECTION_CONFLICT");
    return latest;
  }

  /** Require the saved receipt, event sequence and native retained receipt to agree exactly. */
  private async committedUpstreamReceipt(projectId: string, event: CommittedDomainEvent): Promise<ProjectGitUpstreamReceipt> {
    let saved: ProjectGitUpstreamReceipt;
    try { saved = parseProjectGitUpstreamReceipt(event.payload["receipt"]); }
    catch { throw failure("PROJECT_GIT_UPSTREAM_JOURNAL_CONFLICT"); }
    const observed = await this.dependencies.git.readUpstreamReceipt(projectId, saved.receiptId);
    if (observed === undefined || saved.projectId !== projectId || saved.sourceVersion !== event.aggregate.sequence ||
      JSON.stringify(saved) !== JSON.stringify(observed)) throw failure("PROJECT_GIT_UPSTREAM_CUSTODY_CONFLICT");
    return observed;
  }

  /** Verify an explicitly selected upstream receipt against the Task’s source commit and repository generation. */
  private async validateUpstreamSelection(projectId: string, git: TaskGitContract, tenantId: string): Promise<void> {
    if (git.upstreamSource === undefined) return;

    const event = (await this.upstreamEvents(projectId, tenantId)).find((event) =>
      (event.payload["receipt"] as unknown as ProjectGitUpstreamReceipt)?.receiptId === git.upstreamSource!.receiptId);
    if (event === undefined) throw failure("PROJECT_GIT_UPSTREAM_NOT_COMMITTED");
    const receipt = await this.committedUpstreamReceipt(projectId, event);
    if (receipt.commitSha !== git.upstreamSource.commitSha || receipt.repositoryId !== git.repositoryId ||
      receipt.repositoryGeneration !== git.repositoryGeneration) throw failure("PROJECT_GIT_UPSTREAM_RECEIPT_CONFLICT");
  }

  /** Project native repository identity and current head with the durable upstream receipt status. */
  private async publicBinding(binding: ProjectGitWorkspaceBinding, tenantId: string): Promise<ProjectWorkspaceSummary> {
    return { projectId: binding.projectId, repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
      ...(binding.setupInspection === undefined ? {} : { setupInspection: binding.setupInspection }),
      version: 1, mode: binding.mode, sourceKind: binding.sourceKind, integrationRef: binding.integrationRef,
      initialCommit: binding.initialCommit, headCommit: binding.currentCommit,
      upstream: await this.upstreamProjection(binding.projectId, tenantId) };
  }

  /** Combine native source status with receipt history; an unfinished reconnect intent remains visibly pending. */
  private async upstreamProjection(projectId: string, tenantId: string): Promise<ProjectWorkspaceSummary["upstream"]> {
    const events = await this.upstreamEvents(projectId, tenantId);
    const latest = events.at(-1);
    const latestReceipt = latest === undefined ? undefined : await this.committedUpstreamReceipt(projectId, latest);
    const connection = await this.upstreamConnection(projectId, tenantId);
    const upstream: ProjectGitUpstreamStatus = connection?.payload["phase"] === "intent"
      ? { status: "missing", refs: [], reasonCode: "PROJECT_GIT_UPSTREAM_CONNECTION_PENDING" }
      : await this.dependencies.git.readUpstream(projectId);
    return { ...upstream, version: events.length, ...(latestReceipt === undefined ? {} : { latestReceipt }) };
  }

  /** Persist replay-fingerprinted Git facts, optionally checking Task authority atomically with the append. */
  private async append(input: {
    readonly schema: string; readonly aggregateType: string; readonly aggregateId: string;
    readonly projectId: string; readonly version: number; readonly key: string;
    readonly payload: JsonObject; readonly authority: ProjectWorkspaceAuthority; readonly agentAttemptId?: string;
    readonly taskFence?: TaskGitUpstreamCommitFence;
  }): Promise<void> {
    const request = {
      expectedVersion: input.version, idempotencyKey: input.key,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify(input.payload)),
      event: {
        id: this.dependencies.ids.nextId(), schema: input.schema,
        tenantId: input.authority.tenantId, aggregateType: input.aggregateType, aggregateId: input.aggregateId,
        projectId: input.projectId, occurredAt: this.dependencies.clock.now(),
        actor: { kind: (input.agentAttemptId ?? input.authority.agentAttemptId) === undefined ? "human" as const : "agent" as const, id: input.authority.actorId,
          ...((input.agentAttemptId ?? input.authority.agentAttemptId) === undefined ? {} : { agentAttemptId: (input.agentAttemptId ?? input.authority.agentAttemptId)! }) },
        correlationId: input.authority.correlationId, classification: input.authority.classification,
        payload: input.payload,
      },
    };
    const result = input.taskFence === undefined
      ? await this.dependencies.events.append(request)
      : await this.dependencies.events.appendWithPreconditions!(request, input.taskFence.preconditions(), input.taskFence.assertCurrent);
    if (result.status === "preconditionConflict") throw taskGitUpstreamAuthorityChanged();
    if (result.status !== "appended" && result.status !== "deduplicated") throw failure("PROJECT_GIT_JOURNAL_CONFLICT");
  }
}

/** Materialize native metadata as JSON before journaling it. */
function json(value: object): JsonObject { return JSON.parse(JSON.stringify(value)) as JsonObject; }

/** Expose an exact workspace/Git reason as a typed conflict. */
function failure(reason: string): Error { return Object.assign(new Error(reason), { statusCode: 409, orchestraReasonCode: reason }); }

/** Return the common not-found outcome for an absent workspace capability or binding. */
function unavailable(): Error { return Object.assign(new Error("PROJECT_WORKSPACE_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "PROJECT_WORKSPACE_NOT_FOUND" }); }

/** Order branch names and commits deterministically without locale-dependent collation. */
function lexical(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
