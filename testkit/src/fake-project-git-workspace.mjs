/** In-memory Git custody model uses explicit revisions and result scripts; it never runs Git or changes source files. */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** FR-GIT-001–004: deterministic filesystem-custody fake, never Task authority. */
export class FakeProjectGitWorkspace {
  #bindings = new Map();
  #requests = new Map();
  #attempts = new Map();
  #workspaces = new Map();
  #activeAttempts = new Map();
  #results = new Map();
  #candidates = new Map();
  #files = new Map();
  #changes = new Map();
  #diffs = new Map();
  #folders = new Map();
  #inspections = new Map();
  #failures = new Map();
  #upstreams = new Map();
  #upstreamConnections = new Map();
  #upstreamReceipts = new Map();
  #repositoryRevisions = new Map();
  #mergeAncestors = new Map();
  #options;
  #preparationScripts = new Map();
  #histories = new Map();
  #historyDiffs = new Map();
  #searches = new Map();
  #checkouts = new Map();
  #dependencyRepairs = new Map();
  #dependencyRepairReceipts = new Map();
  #taskCheckoutGroups = new Map();
  observations = [];

  /** Script private checkout membership without touching a real source folder. */
  setTaskCheckouts(projectId, groups) { this.#taskCheckoutGroups.set(projectId, clone(groups)); }
  /** Metadata-only fake of native physical membership. */
  async listTaskCheckouts(projectId) {
    this.#observe("listTaskCheckouts", { projectId });
    return clone(this.#taskCheckoutGroups.get(projectId) ?? []);
  }
  /** Validate fresh custody before recording the exact simulated archive effect. */
  async archiveTaskCheckout(input, validate, signal) {
    if (signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
    await validate();
    if (signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
    this.#observe("archiveTaskCheckout", input);
    this.#taskCheckoutGroups.set(input.projectId, (this.#taskCheckoutGroups.get(input.projectId) ?? []).filter(group => group.workspaceId !== input.workspaceId));
  }

  /** Match selected paths exactly against bound roots and reject ambiguous project matches. */
  async findProjectForFolder(projectIds, selectedPath) {
    this.#observe("findProjectForFolder", { projectIds, selectedPath });
    const matches = projectIds.filter(id => this.#bindings.get(id)?.workspaceRoot === selectedPath);
    if (matches.length > 1) fail("PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS");
    return matches[0];
  }
  /** Return the bound root's final path component and selection mode without inspecting disk. */
  async readProjectFolder(projectId) {
    this.#observe("readProjectFolder", { projectId });
    const binding = this.#bindings.get(projectId);
    return binding === undefined ? undefined : { label: binding.workspaceRoot.split(/[\\/]/u).at(-1), mode: binding.mode };
  }

  /** Store a detached history page keyed by project, revision, path, and offset. */
  setHistory(projectId, history) { this.#histories.set(JSON.stringify([projectId, history.revision, history.path, history.offset]), clone(history)); }
  /** Store a detached file-history diff keyed by project, revision, commit, and path. */
  setHistoryDiff(projectId, diff) { this.#historyDiffs.set(JSON.stringify([projectId, diff.revision, diff.commitSha, diff.path]), clone(diff)); }
  /** Store a detached search reply for exact project/revision/kind/query coordinates. */
  setSearchResponse(projectId, response) { this.#searches.set(JSON.stringify([projectId, response.workspaceRevision, response.kind, response.query]), clone(response)); }
  /** Require a project binding and an explicitly scripted history page. */
  async readHistory(projectId, revision, path, offset = 0) {
    this.#observe("readHistory", { projectId, revision, path, offset }); this.#binding(projectId);
    const result = this.#histories.get(JSON.stringify([projectId, revision, path, offset]));
    if (result === undefined) fail("PROJECT_GIT_FAKE_HISTORY_NOT_SCRIPTED");
    return clone(result);
  }
  /** Require a project binding and an explicitly scripted history diff. */
  async readHistoryDiff(projectId, revision, commitSha, path) {
    this.#observe("readHistoryDiff", { projectId, revision, commitSha, path }); this.#binding(projectId);
    const result = this.#historyDiffs.get(JSON.stringify([projectId, revision, commitSha, path]));
    if (result === undefined) fail("PROJECT_GIT_FAKE_HISTORY_DIFF_NOT_SCRIPTED");
    return clone(result);
  }

  /** Configure a fixed initial commit, injected clock, and optional source fixtures. */
  constructor(options = {}) {
    this.#options = { initialCommit: "a".repeat(40), now: () => "2026-09-08T00:00:00.000Z", ...options };
  }

  /** Store the detached inspection result for an exact root string. */
  setWorkspaceInspection(root, value) { this.#inspections.set(root, clone(value)); }

  /** Store a detached folder revision, tree, and file-content fixture for a project. */
  setFolder(projectId, snapshot) { this.#folders.set(projectId, clone(snapshot)); }

  /** Return a scripted inspection or an empty, Git-unavailable observation at the injected time. */
  async inspectWorkspace(root) {
    this.#observe("inspectWorkspace", { root });
    return clone(this.#inspections.get(root) ?? { observedAt: this.#options.now(), hasFiles: false, git: "unavailable" });
  }

  /** Return direct children under the requested prefix after checking any supplied folder revision. */
  async readFolderTree(projectId, revision, prefix = "") {
    this.#observe("readFolderTree", { projectId, revision, prefix }); this.#binding(projectId);
    const folder = this.#folders.get(projectId);
    if (!folder) fail("PROJECT_GIT_FAKE_FOLDER_NOT_SCRIPTED");
    if (revision !== undefined && revision !== folder.revision) fail("PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE");
    const boundary = prefix === "" ? "" : `${prefix}/`;
    return { commitSha: folder.revision, entries: clone(folder.entries.filter((entry) => entry.path.startsWith(boundary) &&
      entry.path !== prefix && !entry.path.slice(boundary.length).includes("/"))) };
  }

  /** Require the exact scripted folder revision and return copied file bytes. */
  async readFolderFile(projectId, revision, path) {
    this.#observe("readFolderFile", { projectId, revision, path }); this.#binding(projectId);
    const folder = this.#folders.get(projectId);
    if (!folder || folder.revision !== revision) fail("PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE");
    const bytes = folder.files[path];
    if (bytes === undefined) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    return typeof bytes === "string" ? new TextEncoder().encode(bytes) : clone(bytes);
  }

  /** ADR-387: the scripted folder's file as it is now; a path the fixture marks refused reads as absent, as in the tree. */
  async readCurrentFolderFile(projectId, path) {
    this.#observe("readCurrentFolderFile", { projectId, path }); this.#binding(projectId);
    const folder = this.#folders.get(projectId);
    if (!folder) fail("PROJECT_GIT_FAKE_FOLDER_NOT_SCRIPTED");
    const bytes = folder.files[path];
    if (bytes === undefined || folder.refusedPaths?.includes(path)) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    return typeof bytes === "string" ? new TextEncoder().encode(bytes) : clone(bytes);
  }

  /** ADR-387: save over the scripted folder under the per-file fence; text already in place succeeds again. */
  async writeFolderFile(projectId, input) {
    this.#observe("writeFolderFile", { projectId, path: input.path, expectedSha256: input.expectedSha256, byteLength: input.content.byteLength });
    this.#binding(projectId);
    const folder = this.#folders.get(projectId);
    if (!folder) fail("PROJECT_GIT_FAKE_FOLDER_NOT_SCRIPTED");
    if (folder.refusedPaths?.includes(input.path)) fail("PROJECT_GIT_FILE_REFUSED");
    const current = folder.files[input.path];
    const currentSha256 = current === undefined ? null : key(typeof current === "string" ? new TextEncoder().encode(current) : current);
    const sha256 = key(input.content);
    if (currentSha256 !== sha256) {
      if (currentSha256 !== input.expectedSha256) fail("PROJECT_GIT_FILE_CHANGED");
      folder.files[input.path] = new Uint8Array(input.content);
    }
    return { path: input.path, sha256 };
  }

  /** ADR-387: delete from the scripted folder under the same fence; a file already gone succeeds again. */
  async deleteFolderFile(projectId, input) {
    this.#observe("deleteFolderFile", { projectId, ...input }); this.#binding(projectId);
    const folder = this.#folders.get(projectId);
    if (!folder) fail("PROJECT_GIT_FAKE_FOLDER_NOT_SCRIPTED");
    if (folder.refusedPaths?.includes(input.path)) fail("PROJECT_GIT_FILE_REFUSED");
    const current = folder.files[input.path];
    if (current === undefined) return { path: input.path };
    if (key(typeof current === "string" ? new TextEncoder().encode(current) : current) !== input.expectedSha256) fail("PROJECT_GIT_FILE_CHANGED");
    delete folder.files[input.path];
    return { path: input.path };
  }

  /** Replace the one-shot failure configured for an operation name. */
  failNext(operation, reasonCode) { this.#failures.set(operation, reasonCode); }
  /** Script an exact checkout-repair result; the fake never infers Git ancestry or edits files. */
  stageDependencyRepair(operationId, result) { this.#dependencyRepairs.set(operationId, clone(result)); }
  /** Explicit script: no commit, merge, or success is invented by the fake. */
  stageResult(attemptId, result) {
    this.#results.set(attemptId, clone(result));
    const attempt = [...this.#attempts.values()].find(value => value.attemptId === attemptId);
    if (attempt) {
      const workspaceKey = attempt.projectId + ":" + attempt.workItemId;
      this.#activeAttempts.set(workspaceKey, { attemptId, fence: attempt.fence });
      if (validBranch(result.branch)) this.#workspaces.get(workspaceKey).branch = result.branch;
    }
  }
  /** Explicit immutable read scripts; never estimate numstat or synthesize a patch. */
  stageCandidateChanges(candidateId, changes) { this.#changes.set(candidateId, clone(changes)); }

  /** Script a candidate-wide or path-specific patch without deriving it from file content. */
  stageCandidateDiff(candidateId, patch, path) { this.#diffs.set(JSON.stringify([candidateId, path ?? null]), patch); }
  /** Explicit local-ref observations; the fake never invents a newer source commit. */
  stageUpstream(projectId, status) { this.#upstreams.set(projectId, clone(status)); }

  /** Script the upstream status that a later connection call will expose. */
  stageUpstreamConnection(projectId, status) { this.#upstreamConnections.set(projectId, clone(status)); }
  /** Source bytes alone do not admit a revision; reads still require its exact receipt. */
  stageRevisionFiles(projectId, commitSha, files) { this.#files.set(projectId + ":" + commitSha, clone(files)); }
  /** Script an external move of the bound branch; retain its prior observed revision. */
  stageRepositoryHead(projectId, commitSha, files) {
    const binding = this.#binding(projectId);
    const revisions = this.#repositoryRevisions.get(projectId);
    revisions.add(binding.currentCommit); revisions.add(commitSha);
    binding.currentCommit = commitSha;
    this.stageRevisionFiles(projectId, commitSha, files);
  }

  /** Script real stage boundaries, blocked reads and failures without inventing progress. */
  stagePreparation(projectId, script) { this.#preparationScripts.set(projectId, script); }

  /** Replay an identical binding request or synthesize its selected/managed custody after optional preparation callbacks. */
  async prepareProject(input, onProgress) {
    this.#observe("prepareProject", input);
    const existing = this.#bindings.get(input.projectId);
    if (existing) {
      if (JSON.stringify(this.#requests.get(input.projectId)) !== JSON.stringify(input)) fail("PROJECT_GIT_ALREADY_BOUND");
      return clone(existing);
    }
    if (input.repositoryGeneration !== 1) fail("PROJECT_GIT_GENERATION_INVALID");
    const script = this.#preparationScripts.get(input.projectId);
    if (script !== undefined) await script(onProgress ?? (() => undefined));
    const sourceKind = input.sourceKind === "auto" ? input.sourceRoot === undefined ? "empty" : this.#options.sourceKind ?? "files" : input.sourceKind;
    const selectedRoot = input.workspaceRoot ?? (sourceKind === "git" ? input.sourceRoot : undefined);
    const selected = selectedRoot !== undefined && (input.workspaceSelectionMode !== "importFolder" || sourceKind === "git");
    const root = selected ? selectedRoot : "/fake/workspaces/" + key(input.projectId);
    const binding = { projectId: input.projectId, repositoryId: input.repositoryId, repositoryGeneration: 1,
      mode: selected ? "selected" : "managed",
      sourceKind,
      repositoryPath: "/fake/private/" + key(input.projectId) + "/repository.git", workspaceRoot: root,
      integrationRef: "refs/heads/main",
      initialCommit: this.#options.initialCommit, currentCommit: this.#options.initialCommit };
    this.#requests.set(input.projectId, clone(input));
    this.#bindings.set(input.projectId, binding);
    this.#repositoryRevisions.set(input.projectId, new Set([binding.initialCommit]));
    this.#files.set(input.projectId + ":" + binding.currentCommit, clone(this.#options.initialFiles ?? {}));
    return clone(binding);
  }

  /**
   * ADR-353: script a human's Git checkout at `root`: each branch's commits, oldest first, and the files of its newest
   * commit. A checkout that is not scripted is not a Git repository.
   */
  setCheckout(root, checkout) { this.#checkouts.set(root, clone(checkout)); }

  /** ADR-353: the repository identity and integration commit an archive records; the code itself travels through Git. */
  async describeProjectRepository(projectId) {
    this.#observe("describeProjectRepository", { projectId });
    const failure = this.#failures.get("describeProjectRepository");
    if (failure !== undefined) { this.#failures.delete("describeProjectRepository"); fail(failure); }
    const binding = this.#binding(projectId);
    return { repositoryId: binding.repositoryId, repositoryGeneration: 1, integrationRef: binding.integrationRef,
      initialCommit: binding.initialCommit, currentCommit: binding.currentCommit, objectFormat: binding.initialCommit.length === 64 ? "sha256" : "sha1" };
  }

  /**
   * ADR-353: bind an arriving project to a scripted checkout whose integration branch holds the archived initial and
   * current commits, keeping the archived identity; the checkout is never changed. A held project is refused.
   */
  async adoptProjectRepository(input) {
    this.#observe("adoptProjectRepository", { projectId: input.projectId, sourceRoot: input.sourceRoot, facts: input.facts, restoreDigest: input.restoreDigest });
    const failure = this.#failures.get("adoptProjectRepository");
    if (failure !== undefined) { this.#failures.delete("adoptProjectRepository"); fail(failure); }
    if (this.#bindings.has(input.projectId)) fail("PROJECT_GIT_ARCHIVE_TARGET_PRESENT");
    const checkout = this.#checkouts.get(input.sourceRoot);
    if (checkout === undefined) fail("PROJECT_GIT_ARCHIVE_NOT_GIT");
    const commits = checkout.branches?.[input.facts.integrationRef.slice("refs/heads/".length)];
    if (commits === undefined) fail("PROJECT_GIT_ARCHIVE_BRANCH_MISSING");
    if (!commits.includes(input.facts.initialCommit) || !commits.includes(input.facts.currentCommit)) fail("PROJECT_GIT_ARCHIVE_COMMIT_MISSING");
    const head = commits.at(-1);
    const binding = { projectId: input.projectId, repositoryId: input.facts.repositoryId, repositoryGeneration: 1, mode: "selected", sourceKind: "git",
      repositoryPath: "/fake/private/" + key(input.projectId) + "/repository.git", workspaceRoot: input.sourceRoot,
      integrationRef: input.facts.integrationRef, initialCommit: input.facts.initialCommit, currentCommit: head };
    this.#bindings.set(input.projectId, binding);
    this.#requests.set(input.projectId, { restoreDigest: input.restoreDigest });
    this.#repositoryRevisions.set(input.projectId, new Set([binding.initialCommit]));
    this.#files.set(input.projectId + ":" + head, clone(checkout.files ?? {}));
    return clone(binding);
  }

  /** ADR-353: forget an import's custody with this digest; the checkout and custody bound any other way are never touched. */
  async discardRestoredProject(projectId, restoreDigest) {
    this.#observe("discardRestoredProject", { projectId, restoreDigest });
    if (this.#bindings.has(projectId) && this.#requests.get(projectId)?.restoreDigest !== restoreDigest) fail("PROJECT_GIT_ARCHIVE_DISCARD_REFUSED");
    this.#bindings.delete(projectId);
    this.#requests.delete(projectId);
    this.#repositoryRevisions.delete(projectId);
  }

  /** Record the lookup and return a detached binding, if present. */
  async readProject(projectId) { this.#observe("readProject", { projectId }); return clone(this.#bindings.get(projectId)); }
  /** Supply the ancestor commits recognized for a particular project target revision. */
  scriptMergeAncestors(projectId, targetCommit, ancestors) { this.#mergeAncestors.set(`${projectId}:${targetCommit}`, new Set(ancestors)); }
  /** Report containment from exact target equality or scripted ancestry; do not infer it from branch names. */
  async observeCandidateMerge(projectId, candidateId) {
    this.#observe("observeCandidateMerge", { projectId, candidateId });
    const binding = this.#binding(projectId), candidate = await this.readCandidate(projectId, candidateId);
    if (!candidate) throw new Error("PROJECT_GIT_CANDIDATE_UNAVAILABLE");
    return { targetRef: binding.integrationRef, targetCommit: binding.currentCommit,
      containsCandidate: candidate.commitSha === binding.currentCommit || this.#mergeAncestors.get(`${projectId}:${binding.currentCommit}`)?.has(candidate.commitSha) === true };
  }
  /** Return the synthetic bound source/root and integration ref for native operation tests. */
  async nativeRepository(projectId) {
    this.#observe("nativeRepository", { projectId });
    const binding = this.#binding(projectId), request = this.#requests.get(projectId);
    return { root: binding.sourceKind === "git" ? request.sourceRoot ?? binding.workspaceRoot : binding.workspaceRoot,
      targetRef: binding.integrationRef };
  }
  /** Check whether a revision was explicitly recorded in the project's admitted repository history. */
  async isRepositoryRevision(projectId, commit) {
    this.#observe("isRepositoryRevision", { projectId, commit }); this.#binding(projectId);
    return this.#repositoryRevisions.get(projectId).has(commit);
  }

  /** Return scripted local-ref observations or a missing/not-applicable default based on source kind. */
  async readUpstream(projectId) {
    this.#observe("readUpstream", { projectId });
    return clone(this.#upstreams.get(projectId) ?? { status: this.#binding(projectId).sourceKind === "git" ? "missing" : "notApplicable", refs: [] });
  }

  /** Check repository coordinates and expose the scripted upstream connection without fetching. */
  async connectUpstream(input) {
    this.#observe("connectUpstream", input); repository(this.#binding(input.projectId), input);
    if (this.#binding(input.projectId).sourceKind !== "git") fail("PROJECT_GIT_UPSTREAM_NOT_APPLICABLE");
    if (this.#upstreamConnections.has(input.projectId)) this.#upstreams.set(input.projectId, clone(this.#upstreamConnections.get(input.projectId)));
    if (!this.#upstreams.has(input.projectId)) fail("PROJECT_GIT_FAKE_UPSTREAM_NOT_SCRIPTED");
  }

  /** Replay an exact receipt or admit a currently scripted source ref/commit into a timestamped receipt. */
  async refreshUpstream(input) {
    this.#observe("refreshUpstream", input);
    const binding = this.#binding(input.projectId);
    const existing = this.#upstreamReceipts.get(input.receiptId);
    if (existing) {
      if (existing.projectId !== input.projectId || existing.sourceRef !== input.sourceRef ||
        existing.commitSha !== input.expectedSourceCommit || existing.sourceVersion !== input.sourceVersion) fail("PROJECT_GIT_UPSTREAM_RECEIPT_CONFLICT");
      return clone(existing);
    }
    const source = this.#upstreams.get(input.projectId);
    if (source?.status !== "connected") fail("PROJECT_GIT_UPSTREAM_NOT_CONNECTED");
    if (!source.refs.some((ref) => ref.sourceRef === input.sourceRef && ref.commitSha === input.expectedSourceCommit)) fail("PROJECT_GIT_UPSTREAM_REF_CHANGED");
    const receipt = { receiptId: input.receiptId, projectId: input.projectId, repositoryId: binding.repositoryId,
      repositoryGeneration: binding.repositoryGeneration, sourceRef: input.sourceRef, commitSha: input.expectedSourceCommit,
      importedAt: this.#options.now(), sourceVersion: input.sourceVersion };
    this.#upstreamReceipts.set(input.receiptId, receipt); return clone(receipt);
  }

  /** Return a detached receipt only when its project matches. */
  async readUpstreamReceipt(projectId, receiptId) {
    this.#observe("readUpstreamReceipt", { projectId, receiptId });
    const receipt = this.#upstreamReceipts.get(receiptId); return receipt?.projectId === projectId ? clone(receipt) : undefined;
  }

  /** Validate Git contract/base coordinates and reuse a Task workspace while assigning a collision-free branch for new custody. */
  async allocate(input) {
    this.#observe("allocate", input);
    const publishes = taskGitHasTarget(input.git);
    if (input.git.historyPolicy !== undefined && (publishes || input.git.operation !== "work" || !["preserve", "rewrite"].includes(input.git.historyPolicy))) fail("TASK_GIT_CONTRACT_INVALID");
    const binding = this.#binding(input.projectId);
    repository(binding, input.git);
    const id = input.projectId + ":" + input.attemptId;
    const existing = this.#attempts.get(id);
    if (existing) { sameAttempt(existing, input); return clone(existing); }
    if (!Number.isSafeInteger(input.fence) || input.fence < 1) fail("PROJECT_GIT_FENCE_INVALID");
    const baseCandidate = input.git.baseCandidate === undefined ? undefined : this.#candidate(input.projectId, input.git.baseCandidate.candidateId);
    if (baseCandidate !== undefined && (publishes || input.git.operation !== "work" || baseCandidate.commitSha !== input.git.baseCommit)) fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
    if (publishes) {
      if (input.git.targetRef !== binding.integrationRef || input.git.operation === "integration" &&
        (input.git.expectedTargetCommit !== binding.currentCommit || input.git.baseCommit !== binding.currentCommit)) fail("PROJECT_GIT_TARGET_CONFLICT");
      for (const source of input.git.sourceCandidates ?? []) {
        if (this.#candidate(input.projectId, source.candidateId).commitSha !== source.commitSha) fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
      }
      if (input.git.upstreamSource !== undefined) {
        const source = await this.readUpstreamReceipt(input.projectId, input.git.upstreamSource.receiptId);
        if (!source || source.commitSha !== input.git.upstreamSource.commitSha) fail("PROJECT_GIT_UPSTREAM_NOT_ADMITTED");
      }
    } else if (input.git.baseCommit !== binding.currentCommit &&
      !this.#repositoryRevisions.get(input.projectId).has(input.git.baseCommit) &&
      ![...this.#candidates.values()].some((candidate) => candidate.projectId === input.projectId && candidate.commitSha === input.git.baseCommit)) {
      fail("PROJECT_GIT_BASE_NOT_ADMITTED");
    }
    const workspaceKey = input.projectId + ":" + input.workItemId;
    const retained = this.#workspaces.get(workspaceKey) ?? {
      workspace: input.retainedWorkspace?.workspace ?? binding.workspaceRoot + "/.orchestra/workspaces/@" + key(workspaceKey).slice(0, 24) + "/repository",
      gitDirectory: input.retainedWorkspace?.gitDirectory ?? binding.workspaceRoot + "/.git/worktrees/" + key(workspaceKey).slice(0, 24),
      gitCommonDirectory: input.retainedWorkspace?.gitCommonDirectory ?? binding.workspaceRoot + "/.git",
      branch: input.retainedWorkspace?.branch ?? workBranch(input.projectId, input.workItemId) };
    if (!this.#workspaces.has(workspaceKey) && input.retainedWorkspace === undefined) {
      const preferred = retained.branch;
      for (let suffix = 1; [...this.#workspaces.values()].some(workspace =>
        workspace.gitCommonDirectory === retained.gitCommonDirectory && workspace.branch === retained.branch); suffix += 1) {
        if (suffix >= 1000) fail("PROJECT_GIT_WORK_BRANCH_LIMIT");
        retained.branch = preferred + "-" + suffix;
      }
    }
    if (input.retainedWorkspace !== undefined && (input.retainedWorkspace.workItemId !== input.workItemId ||
      input.retainedWorkspace.projectId !== input.projectId || input.retainedWorkspace.workspace !== retained.workspace)) fail("PROJECT_GIT_AGENT_WORKSPACE_CONFLICT");
    this.#workspaces.set(workspaceKey, retained);
    const { retainedWorkspace: _retained, ...coordinates } = clone(input);
    const attempt = { ...coordinates, repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
      ...retained, baseCommit: input.git.baseCommit };
    this.#attempts.set(id, attempt);
    return clone(attempt);
  }

  /** Require exact attempt and workspace-directory coordinates before treating custody as restored. */
  async restoreAttempt(input) {
    this.#observe("restoreAttempt", input);
    const attempt = this.#attempts.get(input.projectId + ":" + input.attemptId);
    if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
    sameAttempt(attempt, input);
    if (attempt.workspace !== input.workspace || attempt.gitDirectory !== input.gitDirectory ||
      attempt.gitCommonDirectory !== input.gitCommonDirectory) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
  }

  /** Resolve the active writer only when its recorded Task and fence still match. */
  async readWorkspaceWriter(projectId, workItemId) {
    this.#observe("readWorkspaceWriter", { projectId, workItemId });
    const active = this.#activeAttempts.get(projectId + ":" + workItemId);
    if (active === undefined) return undefined;
    const attempt = this.#attempts.get(projectId + ":" + active.attemptId);
    if (!attempt || attempt.projectId !== projectId || attempt.workItemId !== workItemId || attempt.fence !== active.fence) fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    return clone(attempt);
  }

  /** Require matching owner, Git contract, and active fence before returning the retained attempt. */
  async readRetainedAttempt(input) {
    this.#observe("readRetainedAttempt", input);
    repository(this.#binding(input.projectId), input.git);
    const active = this.#activeAttempts.get(input.projectId + ":" + input.workItemId);
    if (!active) return undefined;
    const attempt = this.#attempts.get(input.projectId + ":" + active.attemptId);
    if (!attempt || attempt.workItemId !== input.workItemId || attempt.agentId !== input.agentId ||
      attempt.fence !== active.fence || JSON.stringify(attempt.git) !== JSON.stringify(input.git)) fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    await this.restoreAttempt(attempt);
    return clone(attempt);
  }

  /** Require the same project, Task, owner, and contract with a new higher fence, then reuse predecessor custody. */
  async recoverAttempt(input) {
    this.#observe("recoverAttempt", input);
    const previous = input.predecessor;
    if (input.projectId !== previous.projectId || input.workItemId !== previous.workItemId || input.agentId !== previous.agentId ||
      input.attemptId === previous.attemptId || input.fence <= previous.fence || JSON.stringify(input.git) !== JSON.stringify(previous.git)) fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    await this.restoreAttempt(previous);
    const { predecessor: _previous, excludeOutput: _output, ...coordinates } = input;
    return this.allocate({ ...coordinates, retainedWorkspace: previous });
  }

  /** Validate custody, quiesce any older writer, revalidate, and record the newer writer fence. */
  async activateAttempt(input, quiesce, validate) {
    this.#observe("activateAttempt", input);
    await validate?.();
    await this.restoreAttempt(input);
    const workspaceKey = input.projectId + ":" + input.workItemId;
    const previous = this.#activeAttempts.get(workspaceKey);
    if (previous?.attemptId === input.attemptId && previous.fence === input.fence) return;
    if (previous !== undefined && input.fence <= previous.fence) fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
    if (previous !== undefined) await quiesce(previous.attemptId);
    await validate?.();
    this.#activeAttempts.set(workspaceKey, { attemptId: input.attemptId, fence: input.fence });
  }

  /** Match the native repair's exact active-writer and replay fences around an explicitly scripted result. */
  async repairTaskDependencies(input, validate) {
    this.#observe("repairTaskDependencies", input);
    await validate();
    const attempt = this.#attempts.get(input.projectId + ":" + input.attemptId);
    if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
    const current = () => {
      sameAttempt(attempt, input);
      repository(this.#binding(input.projectId), input.git);
      const active = this.#activeAttempts.get(input.projectId + ":" + input.workItemId);
      if (active?.attemptId !== input.attemptId || active.fence !== input.fence) fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
    };
    current();
    const key = input.projectId + ":" + input.operationId;
    const { retainedWorkspace: _retained, ...selection } = input;
    const receipt = this.#dependencyRepairReceipts.get(key);
    if (receipt && JSON.stringify(receipt.selection) !== JSON.stringify(selection)) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
    if (receipt) return clone(receipt.result);
    const result = this.#dependencyRepairs.get(input.operationId);
    if (!result) fail("PROJECT_GIT_FAKE_DEPENDENCY_REPAIR_NOT_SCRIPTED");
    await validate(); current();
    if (result.status !== "needsWork") this.#dependencyRepairReceipts.set(key, { selection: clone(selection), result: clone(result) });
    return clone(result);
  }

  /** Historical positive evidence is readable after a later writer takes over, without performing another repair. */
  async readTaskDependencyRepair(input) {
    this.#observe("readTaskDependencyRepair", input); this.#binding(input.projectId);
    const receipt = this.#dependencyRepairReceipts.get(input.projectId + ":" + input.operationId);
    return receipt ? { ...clone(receipt.result), workItemId: receipt.selection.workItemId } : undefined;
  }

  /** Validate active custody and explicitly staged change evidence, then retain a deterministic candidate without creating a commit. */
  async seal(input) {
    this.#observe("seal", input);
    const attempt = this.#attempts.get(input.projectId + ":" + input.attemptId);
    if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
    sameAttempt(attempt, input);
    const active = this.#activeAttempts.get(input.projectId + ":" + input.workItemId);
    if (active?.attemptId !== input.attemptId || active.fence !== input.fence) fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
    if (input.workspace !== attempt.workspace) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
    const result = this.#results.get(input.attemptId);
    if (!result) fail("PROJECT_GIT_FAKE_RESULT_NOT_SCRIPTED");
    if (result.reasonCode) fail(result.reasonCode);
    const branch = result.branch === undefined ? attempt.branch : result.branch;
    if (!validBranch(branch)) fail("PROJECT_GIT_ATTEMPT_BRANCH_REQUIRED");
    const publishes = taskGitHasTarget(attempt.git);
    const rewrittenWork = !publishes && attempt.git.operation === "work" && attempt.git.historyPolicy === "rewrite";
    if (!rewrittenWork && result.baseIsAncestor === false) fail("PROJECT_GIT_BASE_NOT_ANCESTOR");
    if (!Array.isArray(result.changedPaths)) fail("PROJECT_GIT_CHANGESET_EMPTY");
    if (input.repositoryChanges?.mode === "commit") {
      const { paths = [], commitSha } = input.repositoryChanges;
      if (commitSha !== undefined && commitSha !== result.commitSha) fail("PROJECT_GIT_SUBMISSION_COMMIT_NOT_IN_BRANCH");
      if (commitSha === undefined && paths.some(path => (result.uncommittedPaths ?? []).includes(path))) fail("PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED");
      if (paths.some(path => !result.changedPaths.includes(path))) fail("PROJECT_GIT_REPORTED_CHANGE_MISSING");
    }
    if (publishes && (attempt.git.sourceCandidates ?? []).some((source) =>
      !(result.mergedCandidateIds ?? []).includes(source.candidateId))) fail("PROJECT_GIT_SOURCE_NOT_INTEGRATED");
    if (attempt.git.upstreamSource !== undefined && !(result.mergedUpstreamReceiptIds ?? []).includes(attempt.git.upstreamSource.receiptId)) fail("PROJECT_GIT_UPSTREAM_NOT_INTEGRATED");
    const candidateId = "git-candidate:" + key(input.projectId + "\0" + input.attemptId + "\0" + input.fence + "\0" + result.commitSha);
    const existing = this.#candidates.get(candidateId);
    if (existing) {
      if (existing.branch !== branch) fail("PROJECT_GIT_CANDIDATE_BRANCH_CONFLICT");
      return clone(existing);
    }
    const candidate = { candidateId, projectId: input.projectId, repositoryId: attempt.repositoryId,
      repositoryGeneration: attempt.repositoryGeneration, workItemId: input.workItemId, agentId: input.agentId,
      attemptId: input.attemptId, fence: input.fence, baseCommit: attempt.baseCommit, branch,
      commitSha: result.commitSha, treeSha: result.treeSha ?? key(JSON.stringify(result.files ?? {})),
      changedPaths: clone(result.changedPaths), git: clone(attempt.git), sealedAt: this.#options.now() };
    this.#candidates.set(candidateId, candidate);
    this.#files.set(input.projectId + ":" + candidate.commitSha, clone(result.files ?? {}));
    return clone(candidate);
  }

  /** Return a detached candidate only within its recorded project. */
  async readCandidate(projectId, candidateId) {
    this.#observe("readCandidate", { projectId, candidateId });
    const candidate = this.#candidates.get(candidateId);
    return candidate?.projectId === projectId ? clone(candidate) : undefined;
  }

  /** Return detached candidates for the requested project in insertion order. */
  async listCandidates(projectId, selection) {
    this.#observe("listCandidates", { projectId, ...(selection === undefined ? {} : { selection }) });
    return [...this.#candidates.values()].filter((candidate) => candidate.projectId === projectId &&
      (selection?.workItemId === undefined || candidate.workItemId === selection.workItemId) &&
      (selection?.attemptId === undefined || candidate.attemptId === selection.attemptId) &&
      (selection?.fence === undefined || candidate.fence === selection.fence) &&
      (selection?.candidateIds === undefined || selection.candidateIds.includes(candidate.candidateId)) &&
      (selection?.commitSha === undefined || candidate.commitSha === selection.commitSha)).map(clone);
  }

  /** Enforce the candidate publication contract and expected target, then move only the fake project revision. */
  async publish(input) {
    this.#observe("publish", input);
    const binding = this.#binding(input.projectId);
    const candidate = this.#candidate(input.projectId, input.candidateId);
    if (!taskGitHasTarget(candidate.git) || input.targetRef !== binding.integrationRef ||
      input.targetRef !== candidate.git.targetRef || input.expectedTargetCommit !== candidate.git.expectedTargetCommit) {
      fail("PROJECT_GIT_PUBLICATION_CONTRACT_MISMATCH");
    }
    const current = binding.currentCommit;
    if (current !== input.expectedTargetCommit && current !== candidate.commitSha) {
      return { status: "conflict", ...clone(input), actualTargetCommit: current };
    }
    this.#repositoryRevisions.get(input.projectId).add(current);
    this.#repositoryRevisions.get(input.projectId).add(candidate.commitSha);
    binding.currentCommit = candidate.commitSha;
    return { status: current === candidate.commitSha ? "alreadyApplied" : "applied", projectId: input.projectId,
      candidateId: input.candidateId, targetRef: input.targetRef, previousCommit: input.expectedTargetCommit, commitSha: candidate.commitSha };
  }

  /** Project direct children from admitted revision file fixtures, deriving deterministic object IDs and sizes. */
  async readTree(projectId, commit, prefix = "", source) {
    this.#observe("readTree", { projectId, commit, prefix, ...(source === undefined ? {} : { source }) });
    const selected = this.#readable(projectId, commit, source);
    const files = this.#files.get(projectId + ":" + selected) ?? {};
    const entries = new Map();
    for (const [path, contents] of Object.entries(files)) {
      const suffix = prefix === "" ? path : path.startsWith(prefix + "/") ? path.slice(prefix.length + 1) : undefined;
      if (suffix === undefined) continue;
      const piece = suffix.split("/")[0];
      const name = prefix === "" ? piece : prefix + "/" + piece;
      const directory = suffix.includes("/");
      entries.set(name, { path: name, kind: directory ? "directory" : "file", objectId: key(directory ? name : contents),
        sizeBytes: directory ? 0 : Buffer.byteLength(contents) });
    }
    return { commitSha: selected, entries: [...entries.values()].sort((left, right) => left.path.localeCompare(right.path)) };
  }

  /** Return copied bytes for an admitted revision/path or fail when the file is absent. */
  async readFile(projectId, commit, path, source) {
    this.#observe("readFile", { projectId, commit, path, ...(source === undefined ? {} : { source }) });
    const selected = this.#readable(projectId, commit, source);
    const value = this.#files.get(projectId + ":" + selected)?.[path];
    if (value === undefined) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    return Buffer.from(value);
  }
  /** Use an exact scripted reply, or perform bounded case-insensitive path matching for file-name searches only. */
  async searchRevision(projectId, commit, kind, query, source, site) {
    this.#observe("searchRevision", { projectId, commit, kind, query, ...(source === undefined ? {} : { source }), ...(site === undefined ? {} : { site }) });
    const selected = this.#readable(projectId, commit, source);
    const scripted = this.#searches.get(JSON.stringify([projectId, selected, kind, query]));
    if (scripted !== undefined) return clone(scripted);
    if (kind !== "files") fail("PROJECT_GIT_FAKE_SEARCH_NOT_SCRIPTED");
    const matches = Object.keys(this.#files.get(projectId + ":" + selected) ?? {}).sort()
      .filter(path => path.toLowerCase().includes(query.toLowerCase()));
    return { workspaceRevision: selected, kind, query, truncated: matches.length > 200,
      results: matches.slice(0, 200).map(path => ({ kind: "file", relativePath: path, name: path.split("/").at(-1) })),
      coverage: { semanticLanguages: ["typescript", "javascript"], textualFallback: true } };
  }

  /** Return the explicitly scripted changeset with authoritative candidate coordinates. */
  async readCandidateChanges(projectId, candidateId) {
    this.#observe("readCandidateChanges", { projectId, candidateId });
    const candidate = this.#candidate(projectId, candidateId);
    repository(this.#binding(projectId), candidate);
    const changes = this.#changes.get(candidateId);
    if (changes === undefined) fail("PROJECT_GIT_FAKE_CHANGESET_NOT_SCRIPTED");
    return { ...clone(changes), candidateId, baseCommit: candidate.baseCommit, commitSha: candidate.commitSha };
  }

  /** Return an explicitly scripted patch with candidate/base/commit coordinates. */
  async readCandidateDiff(projectId, candidateId, path) {
    this.#observe("readCandidateDiff", { projectId, candidateId, path });
    const candidate = this.#candidate(projectId, candidateId);
    repository(this.#binding(projectId), candidate);
    const patch = this.#diffs.get(JSON.stringify([candidateId, path ?? null]));
    if (patch === undefined) fail("PROJECT_GIT_FAKE_DIFF_NOT_SCRIPTED");
    return { candidateId, baseCommit: candidate.baseCommit, commitSha: candidate.commitSha,
      ...(path === undefined ? {} : { path }), patch };
  }
  /** Admit only the current revision, recorded repository/candidate revisions, or an exact upstream receipt. */
  #readable(projectId, commit, source) {
    const binding = this.#binding(projectId);
    if (source !== undefined) {
      const receipt = this.#upstreamReceipts.get(source.receiptId);
      if (!receipt || receipt.projectId !== projectId || receipt.commitSha !== source.commitSha || commit !== source.commitSha) fail("PROJECT_GIT_REVISION_UNAVAILABLE");
      repository(binding, receipt);
      return commit;
    }
    if (commit === undefined || commit === binding.currentCommit) return binding.currentCommit;
    if (this.#repositoryRevisions.get(projectId).has(commit)) return commit;
    if (![...this.#candidates.values()].some((candidate) => candidate.projectId === projectId && candidate.commitSha === commit)) fail("PROJECT_GIT_REVISION_UNAVAILABLE");
    return commit;
  }
  /** Resolve an internal project binding or fail with a stable missing-binding code. */
  #binding(projectId) { const value = this.#bindings.get(projectId); if (!value) fail("PROJECT_GIT_BINDING_MISSING"); return value; }
  /** Resolve an internal candidate only within the requested project. */
  #candidate(projectId, id) { const value = this.#candidates.get(id); if (value?.projectId !== projectId) fail("PROJECT_GIT_CANDIDATE_MISSING"); return value; }
  /** Record detached operation input before consuming any one-shot scripted failure. */
  #observe(operation, input) {
    this.observations.push({ operation, input: clone(input) });
    const reason = this.#failures.get(operation);
    if (reason) { this.#failures.delete(operation); fail(reason); }
  }
}

/** Recognize contracts carrying both a publication target ref and expected target commit. */
function taskGitHasTarget(git) {
  return git.targetRef !== undefined && git.expectedTargetCommit !== undefined;
}

/** Detach fixture values while preserving undefined for absent records. */
function clone(value) { return value === undefined ? undefined : structuredClone(value); }

/** Hash text or bytes into a deterministic fixture identity. */
function key(value) { return createHash("sha256").update(value).digest("hex"); }
/** Same stable, bounded ref coordinates as local custody. */
function workBranch(projectId, workItemId) {
  /** Encode a fixed digest prefix as a padded base-36 branch coordinate. */
  const short = value => BigInt(`0x${key(value).slice(0, 24)}`).toString(36).padStart(19, "0");
  return `orchestra/work-${short(projectId)}-${short(workItemId)}`;
}

/** Throw a stable Git failure carrying the same reasonCode as its message. */
function fail(reasonCode) { const error = new Error(reasonCode); error.reasonCode = reasonCode; throw error; }

/** Require matching repository identity and generation. */
function repository(binding, coordinate) {
  if (binding.repositoryId !== coordinate.repositoryId || binding.repositoryGeneration !== coordinate.repositoryGeneration) fail("PROJECT_GIT_REPOSITORY_MISMATCH");
}

/** Compare exact custody coordinates and Git values without treating object key order as a change. */
function sameAttempt(attempt, input) {
  if (["projectId", "workItemId", "agentId", "attemptId", "fence"].some((key) => attempt[key] !== input[key]) ||
    !isDeepStrictEqual(attempt.git, input.git)) fail("PROJECT_GIT_ATTEMPT_FENCE_MISMATCH");
}

/** Check the fake's bounded branch-name rules without invoking Git ref validation. */
function validBranch(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    value !== "HEAD" && value !== "@" && !value.startsWith("-") &&
    !/[\s\x00-\x1f\x7f~^:?*\[\\]/u.test(value) && !value.includes("..") && !value.includes("@{") &&
    value.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}
