/** Project corpus search and selective fetch. Search persists authorized source coordinates; fetch rechecks source truth and signs a supplemental context receipt without storing the delivered body in that receipt. */
import {
  PROJECT_CORPUS_FETCH_EVENT_SCHEMA,
  PROJECT_CORPUS_SEARCH_EVENT_SCHEMA,
  canonicalize,
  rankAuthorizedCorpus,
  validateCorpusSourceDocument,
  validateCorpusSourceReference,
  validateProjectCorpusQuery,
  type CanonicalValue,
  type CorpusRetrievalLane,
  type CorpusSearchResult,
  type CorpusSourceReference,
  type CorpusSupplementalReceipt,
  type JsonObject,
  type ProjectCorpusQuery,
} from "../domain/index.js";
import type {
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
  ProjectCorpusAuthorizationPort,
  ProjectCorpusAuthorityContext,
  ProjectCorpusSignerPort,
  ProjectCorpusSourcePort,
  ProjectCorpusRepositorySelector,
  ProjectCorpusSourceFailure,
} from "../ports/index.js";

export interface ProjectCorpusAuthority extends ProjectCorpusAuthorityContext {
  readonly rootContextReceiptId: string;
  readonly rootContextReceiptHash: string;
  readonly destination: string;
  readonly correlationId: string;
  readonly actor: {
    readonly id: string;
    readonly agentAttemptId: string;
    readonly executorId: string;
  };
}

export interface ProjectCorpusServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly receiptIds: IdGeneratorPort;
  readonly sources: ProjectCorpusSourcePort;
  readonly authorization: ProjectCorpusAuthorizationPort;
  readonly signer: ProjectCorpusSignerPort;
  readonly digest: (preimage: string) => string;
}

export interface ProjectCorpusSearchCommand {
  readonly idempotencyKey: string;
  readonly query: ProjectCorpusQuery;
}

export interface ProjectCorpusSearchProjection {
  readonly kind: "projectCorpusSearch";
  readonly operationId: string;
  readonly projectId: string;
  readonly workItemId: string;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly queryHash: string;
  readonly results: readonly CorpusSearchResult[];
  readonly availableLanes: readonly CorpusRetrievalLane[];
  readonly unavailableLanes: readonly CorpusRetrievalLane[];
  readonly laneVersions: readonly string[];
  readonly unavailableSources?: readonly ProjectCorpusSourceFailure[];
}

export interface ProjectCorpusFetchCommand {
  readonly idempotencyKey: string;
  readonly searchOperationId: string;
  readonly resultId: string;
}

export interface ProjectCorpusFetchProjection {
  readonly body: string;
  readonly source: CorpusSourceReference;
  readonly receipt: CorpusSupplementalReceipt;
}

/** Report command replay, result binding or receipt-sequence conflicts separately from unavailable sources. */
export class ProjectCorpusConflictError extends Error {
  override readonly name = "ProjectCorpusConflictError";
}

/** Report unusable sources, integrity failures or malformed stored corpus records with bounded reason codes. */
export class ProjectCorpusUnavailableError extends Error {
  override readonly name = "ProjectCorpusUnavailableError";
}

/** Authorize and rank project sources, then deliver selected bodies with signed receipts tied to the receiving attempt. */
export class ProjectCorpusService {
  readonly #dependencies: ProjectCorpusServiceDependencies;

  /** Retain source resolution, authorization, event persistence and receipt-signing dependencies. */
  constructor(dependencies: ProjectCorpusServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Persist an attempt-scoped ranked result set after source authorization and hash checks; existing operations revalidate access before replay. */
  async search(
    command: ProjectCorpusSearchCommand,
    authority: ProjectCorpusAuthority,
  ): Promise<ProjectCorpusSearchProjection> {
    identifier(command.idempotencyKey);
    const query = validateProjectCorpusQuery(command.query);
    const queryHash = this.#digest(canonicalize(query as unknown as CanonicalValue));
    const operationId = `corpus-search:${this.#digest(canonicalize({
      version: "project-corpus-search-operation.v1",
      projectId: authority.projectId,
      workItemId: authority.workItemId,
      logicalAgentId: authority.logicalAgentId,
      attemptId: authority.attemptId,
      idempotencyKey: command.idempotencyKey,
    })).slice("sha256:".length, "sha256:".length + 48)}`;
    const existing = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "project_corpus_search",
      aggregateId: operationId,
    });
    if (existing.length !== 0) {
      const recovered = searchProjection(existing.at(-1)?.payload);
      if (recovered.queryHash !== queryHash) throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
      this.#assertSearchAuthority(recovered, authority);
      await this.#reauthorizeResults(recovered.results, authority);
      return recovered;
    }

    let documents;
    let unavailableSources: readonly ProjectCorpusSourceFailure[] = [];
    try {
      const sources = this.#dependencies.sources;
      const collection = sources.collect === undefined
        ? { documents: await sources.list(authority, query.sourceKinds), unavailableSources: [] }
        : await sources.collect(authority, query.sourceKinds);
      documents = collection.documents;
      unavailableSources = validateUnavailableSources(collection.unavailableSources);
      if (query.sourceKinds?.length === 1 && unavailableSources.some((source) => source.sourceKind === query.sourceKinds![0])) {
        throw new ProjectCorpusUnavailableError(unavailableSources[0]!.reasonCode);
      }
    } catch (error) {
      throw new ProjectCorpusUnavailableError(sourceFailureReason(error));
    }
    const authorized = [];
    for (const document of documents) {
      validateCorpusSourceDocument(document);
      if (document.reference.locality !== `project:${authority.projectId}`) {
        throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_SCOPE_INVALID");
      }
      if (await this.#dependencies.authorization.authorize(authority, document.reference)) {
        const actualHash = this.#digest(document.body);
        if (actualHash !== (document.bodyHash ?? document.reference.contentHash)) {
          throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_DRIFTED");
        }
        authorized.push(document);
      }
    }
    let lanes;
    try {
      lanes = this.#dependencies.sources.lanes === undefined
        ? {
            available: ["lexical", "metadata"] as const,
            unavailable: ["embedding", "symbol"] as const,
            versions: ["lexical:v1", "metadata:v1"] as const,
          }
        : await this.#dependencies.sources.lanes(authority);
    } catch {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    }
    const laneProjection = validateLaneProjection(lanes);
    const projection: ProjectCorpusSearchProjection = {
      kind: "projectCorpusSearch",
      operationId,
      projectId: authority.projectId,
      workItemId: authority.workItemId,
      logicalAgentId: authority.logicalAgentId,
      attemptId: authority.attemptId,
      queryHash,
      results: rankAuthorizedCorpus(
        authorized,
        query,
        (value) => this.#digest(value),
        laneProjection.available,
      ),
      availableLanes: laneProjection.available,
      unavailableLanes: laneProjection.unavailable,
      laneVersions: laneProjection.versions,
      ...(unavailableSources.length === 0 ? {} : { unavailableSources }),
    };
    const append = await this.#dependencies.events.append({
      expectedVersion: 0,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: queryHash.slice("sha256:".length),
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: PROJECT_CORPUS_SEARCH_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "project_corpus_search",
        aggregateId: operationId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: { kind: "agent", ...authority.actor },
        correlationId: authority.correlationId,
        classification: authority.classifications,
        payload: { type: PROJECT_CORPUS_SEARCH_EVENT_SCHEMA, projection } as unknown as JsonObject,
      },
    });
    if (append.status === "idempotencyConflict") throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
    if (append.status === "versionConflict") throw new ProjectCorpusConflictError("PROJECT_CORPUS_SEARCH_CONFLICT");
    if (append.status === "deduplicated") {
      const committed = searchProjection(append.event.payload);
      this.#assertSearchAuthority(committed, authority);
      return committed;
    }
    return projection;
  }

  /** Resolve an untrusted repository locator through the source adapter and record one verified, authorized result for later fetch. */
  async verifyRepositoryReference(
    command: ProjectCorpusRepositoryReferenceCommand,
    authority: ProjectCorpusAuthority,
  ): Promise<ProjectCorpusSearchProjection> {
    identifier(command.idempotencyKey);
    validateRepositoryCandidate(command.candidate);
    const queryHash = this.#digest(canonicalize({
      version: "project-corpus-serena-candidate.v1",
      candidate: command.candidate as unknown as CanonicalValue,
    }));
    const operationId = `corpus-search:${this.#digest(canonicalize({
      version: "project-corpus-reference-operation.v1",
      projectId: authority.projectId,
      workItemId: authority.workItemId,
      logicalAgentId: authority.logicalAgentId,
      attemptId: authority.attemptId,
      idempotencyKey: command.idempotencyKey,
    })).slice("sha256:".length, "sha256:".length + 48)}`;
    const existing = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "project_corpus_search",
      aggregateId: operationId,
    });
    if (existing.length !== 0) {
      const recovered = searchProjection(existing.at(-1)?.payload);
      if (recovered.queryHash !== queryHash) {
        throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
      }
      this.#assertSearchAuthority(recovered, authority);
      await this.#reauthorizeResults(recovered.results, authority);
      return recovered;
    }
    if (this.#dependencies.sources.verifyRepositoryReference === undefined) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SERENA_REFERENCE_UNAVAILABLE");
    }
    const document = await this.#dependencies.sources.verifyRepositoryReference(
      authority,
      command.candidate,
    );
    if (document === undefined) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SERENA_REFERENCE_INVALID");
    }
    validateCorpusSourceDocument(document);
    if (
      document.reference.sourceKind !== "serenaReference" ||
      document.reference.locality !== `project:${authority.projectId}` ||
      !(await this.#dependencies.authorization.authorize(authority, document.reference))
    ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SERENA_REFERENCE_INVALID");
    const bodyHash = this.#digest(document.body);
    if (bodyHash !== (document.bodyHash ?? document.reference.contentHash)) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_DRIFTED");
    }
    const tokenCount = Math.max(1, Math.ceil(document.body.length / 4));
    if (tokenCount > 16_384) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_TOO_LARGE");
    }
    const lanes = validateLaneProjection(
      this.#dependencies.sources.lanes === undefined
        ? {
            available: ["lexical", "metadata"] as const,
            unavailable: ["embedding", "symbol"] as const,
            versions: ["lexical:v1", "metadata:v1"] as const,
          }
        : await this.#dependencies.sources.lanes(authority),
    );
    const resultId = `corpus-result:${this.#digest(canonicalize({
      version: "project-corpus-serena-result.v1",
      queryHash,
      source: document.reference as unknown as CanonicalValue,
      bodyHash,
      order: 1,
    })).slice("sha256:".length, "sha256:".length + 48)}`;
    const projection: ProjectCorpusSearchProjection = {
      kind: "projectCorpusSearch",
      operationId,
      projectId: authority.projectId,
      workItemId: authority.workItemId,
      logicalAgentId: authority.logicalAgentId,
      attemptId: authority.attemptId,
      queryHash,
      results: [{
        resultId,
        order: 1,
        source: document.reference,
        bodyHash,
        tokenCount,
        matchedTerms: 0,
        exactPhrase: false,
        embeddingSimilarity: 0,
        symbolMatched: command.candidate.symbol !== undefined,
        inclusionReason: "symbol",
      }],
      availableLanes: lanes.available,
      unavailableLanes: lanes.unavailable,
      laneVersions: lanes.versions,
    };
    const append = await this.#dependencies.events.append({
      expectedVersion: 0,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: queryHash.slice("sha256:".length),
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: PROJECT_CORPUS_SEARCH_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "project_corpus_search",
        aggregateId: operationId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: { kind: "agent", ...authority.actor },
        correlationId: authority.correlationId,
        classification: authority.classifications,
        payload: { type: PROJECT_CORPUS_SEARCH_EVENT_SCHEMA, projection } as unknown as JsonObject,
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
    }
    if (append.status === "versionConflict") {
      throw new ProjectCorpusConflictError("PROJECT_CORPUS_SEARCH_CONFLICT");
    }
    const committed = append.status === "deduplicated"
      ? searchProjection(append.event.payload)
      : projection;
    this.#assertSearchAuthority(committed, authority);
    return committed;
  }

  /** Resolve and reauthorize the selected search result before returning its body with a durable receipt chained to this attempt’s prior supplements. */
  async fetch(
    command: ProjectCorpusFetchCommand,
    authority: ProjectCorpusAuthority,
  ): Promise<ProjectCorpusFetchProjection> {
    identifier(command.idempotencyKey);
    identifier(command.searchOperationId);
    identifier(command.resultId);
    const searchEvents = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "project_corpus_search",
      aggregateId: command.searchOperationId,
    });
    const search = searchProjection(searchEvents.at(-1)?.payload);
    this.#assertSearchAuthority(search, authority);
    const result = search.results.find(({ resultId }) => resultId === command.resultId);
    if (result === undefined) throw new ProjectCorpusConflictError("PROJECT_CORPUS_RESULT_NOT_FOUND");
    const document = await this.#resolveCurrent(authority, result.source);
    if (this.#digest(document.body) !== result.bodyHash) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_DRIFTED");
    }

    const aggregateId = `corpus-supplements:${authority.attemptId}`;
    const fingerprint = this.#digest(canonicalize({
      searchOperationId: command.searchOperationId,
      resultId: command.resultId,
    })).slice("sha256:".length);
    const recovered = await this.#dependencies.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "project_corpus_supplement",
      aggregateId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
    });
    if (recovered.status === "idempotencyConflict") {
      throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
    }
    if (recovered.status === "deduplicated") {
      const receipt = this.#fetchReceipt(recovered.event.payload);
      this.#assertReceiptAuthority(receipt, search, result, authority);
      return { body: document.body, source: result.source, receipt };
    }
    const history = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: "project_corpus_supplement",
      aggregateId,
    });
    const prior = history.length === 0 ? undefined : this.#fetchReceipt(history.at(-1)?.payload);
    if (prior !== undefined) this.#assertReceiptAttempt(prior, authority);
    const deliveredAt = this.#dependencies.clock.now();
    const expiresAt = new Date(Date.parse(deliveredAt) + 15 * 60_000).toISOString();
    const unsigned = {
      kind: "projectCorpusSupplementalReceipt" as const,
      receiptId: this.#dependencies.receiptIds.nextId(),
      sequence: history.length + 1,
      rootContextReceiptId: authority.rootContextReceiptId,
      rootContextReceiptHash: digest(authority.rootContextReceiptHash),
      ...(prior === undefined ? {} : { priorSupplementalReceiptHash: prior.manifestHash }),
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      workItemId: authority.workItemId,
      logicalAgentId: authority.logicalAgentId,
      attemptId: authority.attemptId,
      destination: authority.destination,
      queryHash: search.queryHash,
      searchOperationId: search.operationId,
      resultId: result.resultId,
      source: result.source,
      bodyHash: result.bodyHash,
      tokenCount: result.tokenCount,
      authorizationVersion: `work-item:${authority.workItemId}`,
      laneVersions: search.laneVersions,
      deliveredAt,
      expiresAt,
      issuer: this.#dependencies.signer.issuer,
      keyId: this.#dependencies.signer.keyId,
      algorithm: this.#dependencies.signer.algorithm,
    };
    const unsignedPreimage = canonicalize(unsigned as unknown as CanonicalValue);
    const manifestHash = this.#digest(unsignedPreimage);
    const receipt: CorpusSupplementalReceipt = {
      ...unsigned,
      manifestHash,
      signature: this.#dependencies.signer.sign(canonicalize({
        ...unsigned,
        manifestHash,
      } as unknown as CanonicalValue)),
    };
    const append = await this.#dependencies.events.append({
      expectedVersion: history.length,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: fingerprint,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: PROJECT_CORPUS_FETCH_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "project_corpus_supplement",
        aggregateId,
        projectId: authority.projectId,
        occurredAt: deliveredAt,
        actor: { kind: "agent", ...authority.actor },
        correlationId: authority.correlationId,
        classification: authority.classifications,
        payload: { type: PROJECT_CORPUS_FETCH_EVENT_SCHEMA, receipt } as unknown as JsonObject,
      },
    });
    if (append.status === "idempotencyConflict") throw new ProjectCorpusConflictError("PROJECT_CORPUS_IDEMPOTENCY_CONFLICT");
    if (append.status === "versionConflict") throw new ProjectCorpusConflictError("PROJECT_CORPUS_RECEIPT_SEQUENCE_CONFLICT");
    const committed = append.status === "deduplicated" ? this.#fetchReceipt(append.event.payload) : receipt;
    this.#assertReceiptAuthority(committed, search, result, authority);
    return { body: document.body, source: result.source, receipt: committed };
  }

  /** Require current access and an exact source/reference hash match, surfacing drift rather than silently loading changed content. */
  async #resolveCurrent(authority: ProjectCorpusAuthority, reference: CorpusSourceReference) {
    validateCorpusSourceReference(reference);
    if (!(await this.#dependencies.authorization.authorize(authority, reference))) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    }
    let document;
    try { document = await this.#dependencies.sources.resolve(authority, reference); }
    catch (error) { throw new ProjectCorpusUnavailableError(sourceFailureReason(error)); }
    if (document === undefined) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    validateCorpusSourceDocument(document);
    if (canonicalize(document.reference as unknown as CanonicalValue) !== canonicalize(reference as unknown as CanonicalValue)) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_DRIFTED");
    }
    if (this.#digest(document.body) !== (document.bodyHash ?? reference.contentHash)) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SOURCE_DRIFTED");
    }
    return document;
  }

  /** Resolve each recovered result again so a stored search does not bypass current source access or integrity checks. */
  async #reauthorizeResults(results: readonly CorpusSearchResult[], authority: ProjectCorpusAuthority): Promise<void> {
    for (const result of results) await this.#resolveCurrent(authority, result.source);
  }

  /** Keep search results bound to the project, Task, logical agent and execution attempt that requested them. */
  #assertSearchAuthority(search: ProjectCorpusSearchProjection, authority: ProjectCorpusAuthority): void {
    if (
      search.projectId !== authority.projectId ||
      search.workItemId !== authority.workItemId ||
      search.logicalAgentId !== authority.logicalAgentId ||
      search.attemptId !== authority.attemptId
    ) throw new ProjectCorpusConflictError("PROJECT_CORPUS_AUTHORITY_CHANGED");
  }

  /** Bind receipt reuse to the receiving attempt, root context receipt and destination. */
  #assertReceiptAttempt(receipt: CorpusSupplementalReceipt, authority: ProjectCorpusAuthority): void {
    if (
      receipt.tenantId !== authority.tenantId ||
      receipt.projectId !== authority.projectId ||
      receipt.workItemId !== authority.workItemId ||
      receipt.logicalAgentId !== authority.logicalAgentId ||
      receipt.attemptId !== authority.attemptId ||
      receipt.rootContextReceiptId !== authority.rootContextReceiptId ||
      receipt.rootContextReceiptHash !== digest(authority.rootContextReceiptHash) ||
      receipt.destination !== authority.destination
    ) throw new ProjectCorpusConflictError("PROJECT_CORPUS_AUTHORITY_CHANGED");
  }

  /** Require both attempt authority and the exact query/result/source body coordinates on a supplemental receipt. */
  #assertReceiptAuthority(
    receipt: CorpusSupplementalReceipt,
    search: ProjectCorpusSearchProjection,
    result: CorpusSearchResult,
    authority: ProjectCorpusAuthority,
  ): void {
    this.#assertReceiptAttempt(receipt, authority);
    if (
      receipt.queryHash !== search.queryHash ||
      receipt.searchOperationId !== search.operationId ||
      receipt.resultId !== result.resultId ||
      receipt.bodyHash !== result.bodyHash ||
      canonicalize(receipt.source as unknown as CanonicalValue) !==
        canonicalize(result.source as unknown as CanonicalValue)
    ) throw new ProjectCorpusConflictError("PROJECT_CORPUS_RECEIPT_SCOPE_INVALID");
  }

  /** Normalize and validate the injected hasher’s SHA-256 output before using it in identities or receipts. */
  #digest(value: string): string {
    return digest(this.#dependencies.digest(value));
  }

  /** Verify a stored supplemental receipt’s issuer, key, manifest hash and signature before permitting replay. */
  #fetchReceipt(payload: unknown): CorpusSupplementalReceipt {
    const record = object(payload);
    const receipt = object(record["receipt"]);
    if (
      record["type"] !== PROJECT_CORPUS_FETCH_EVENT_SCHEMA ||
      !identifierValue(receipt["receiptId"]) ||
      !/^sha256:[a-f0-9]{64}$/u.test(String(receipt["manifestHash"])) ||
      typeof receipt["signature"] !== "string" ||
      receipt["algorithm"] !== this.#dependencies.signer.algorithm ||
      receipt["issuer"] !== this.#dependencies.signer.issuer ||
      receipt["keyId"] !== this.#dependencies.signer.keyId
    ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_RECEIPT_INVALID");
    const typed = receipt as unknown as CorpusSupplementalReceipt;
    validateCorpusSourceReference(typed.source);
    const { signature, manifestHash, ...unsigned } = typed;
    if (
      this.#digest(canonicalize(unsigned as unknown as CanonicalValue)) !== manifestHash ||
      !this.#dependencies.signer.verify(canonicalize({
        ...unsigned,
        manifestHash,
      } as unknown as CanonicalValue), signature)
    ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_RECEIPT_INVALID");
    return typed;
  }
}

/** Validate a stored bounded result set and its lane/source availability metadata before returning it to a runtime. */
function searchProjection(payload: unknown): ProjectCorpusSearchProjection {
  const record = object(payload);
  const projection = object(record["projection"]);
  if (
    record["type"] !== PROJECT_CORPUS_SEARCH_EVENT_SCHEMA ||
    projection["kind"] !== "projectCorpusSearch" ||
    !identifierValue(projection["operationId"]) ||
    !identifierValue(projection["projectId"]) ||
    !identifierValue(projection["workItemId"]) ||
    !identifierValue(projection["logicalAgentId"]) ||
    !identifierValue(projection["attemptId"]) ||
    !/^sha256:[a-f0-9]{64}$/u.test(String(projection["queryHash"])) ||
    !Array.isArray(projection["results"])
  ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SEARCH_INVALID");
  if (
    projection["results"].length > 20 ||
    projection["results"].some((value, index) => {
      const result = object(value);
      const source = object(result["source"]);
      try {
        validateCorpusSourceReference(source as unknown as CorpusSourceReference);
      } catch {
        return true;
      }
      return !identifierValue(result["resultId"]) || result["order"] !== index + 1 ||
        !/^sha256:[a-f0-9]{64}$/u.test(String(result["bodyHash"]));
    })
  ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SEARCH_INVALID");
  const lanes = validateLaneProjection({
    available: projection["availableLanes"],
    unavailable: projection["unavailableLanes"],
    versions: projection["laneVersions"] ?? ["lexical:v1", "metadata:v1"],
  });
  if (projection["unavailableSources"] !== undefined) validateUnavailableSources(projection["unavailableSources"]);
  return {
    ...(projection as unknown as Omit<ProjectCorpusSearchProjection, "availableLanes" | "unavailableLanes" | "laneVersions">),
    availableLanes: lanes.available,
    unavailableLanes: lanes.unavailable,
    laneVersions: lanes.versions,
  };
}

/** Allow only known source reason codes to cross the adapter boundary; discard arbitrary Git/provider exception text. */
function sourceFailureReason(error: unknown): string {
  const reason = error instanceof Error ? error.message : undefined;
  // Never reflect provider/Git messages, source paths or content into diagnostics.
  return reason !== undefined && ["PROJECT_CORPUS_REPOSITORY_UNAVAILABLE", "PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED",
    "PROJECT_CORPUS_REPOSITORY_INVALID", "PROJECT_CORPUS_SOURCE_COLLISION", "PROJECT_CORPUS_SEARCH_INVALID"].includes(reason)
    ? reason : "PROJECT_CORPUS_SOURCE_UNAVAILABLE";
}

/** Accept only the supported bounded repository-unavailability shape, rejecting extra fields or unknown reason codes. */
function validateUnavailableSources(value: unknown): readonly ProjectCorpusSourceFailure[] {
  if (!Array.isArray(value) || value.length > 1 || value.some((entry) => {
    const item = object(entry);
    return Object.keys(item).some((key) => key !== "sourceKind" && key !== "reasonCode") || item["sourceKind"] !== "repository" ||
      !["PROJECT_CORPUS_REPOSITORY_UNAVAILABLE", "PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED"].includes(String(item["reasonCode"]));
  })) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_SEARCH_INVALID");
  return value as ProjectCorpusSourceFailure[];
}

export interface ProjectCorpusRepositoryReferenceCommand {
  readonly idempotencyKey: string;
  readonly candidate: ProjectCorpusRepositorySelector;
}

/** Require disjoint available/unavailable lists covering every known lane and one unique version identifier per available lane. */
function validateLaneProjection(value: {
  readonly available: unknown;
  readonly unavailable: unknown;
  readonly versions: unknown;
}): {
  readonly available: readonly CorpusRetrievalLane[];
  readonly unavailable: readonly CorpusRetrievalLane[];
  readonly versions: readonly string[];
} {
  const closed: readonly CorpusRetrievalLane[] = ["lexical", "metadata", "embedding", "symbol"];

  const list = (input: unknown): readonly CorpusRetrievalLane[] => {
    if (!Array.isArray(input) || new Set(input).size !== input.length ||
        input.some((entry) => !closed.includes(entry as CorpusRetrievalLane))) {
      throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_LANE_INVALID");
    }
    return input as CorpusRetrievalLane[];
  };
  const available = list(value.available);
  const unavailable = list(value.unavailable);
  if (
    available.some((lane) => unavailable.includes(lane)) ||
    [...available, ...unavailable].length !== closed.length
  ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_LANE_INVALID");
  if (
    !Array.isArray(value.versions) || value.versions.length !== available.length ||
    new Set(value.versions).size !== value.versions.length ||
    value.versions.some((entry) => !identifierValue(entry))
  ) throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_LANE_INVALID");
  return { available, unavailable, versions: value.versions as string[] };
}

/** Require a decoded non-null record before reading stored corpus fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_RECORD_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Accept raw or prefixed lowercase SHA-256 hex and return the canonical prefixed form. */
function digest(value: string): string {
  const normalized = value.startsWith("sha256:") ? value : `sha256:${value}`;
  if (!/^sha256:[a-f0-9]{64}$/u.test(normalized)) {
    throw new ProjectCorpusUnavailableError("PROJECT_CORPUS_DIGEST_INVALID");
  }
  return normalized;
}

/** Bound revision, blob, relative path and line/symbol coordinates before asking the repository adapter to verify them. */
function validateRepositoryCandidate(value: ProjectCorpusRepositorySelector): void {
  if (
    value?.kind !== "repository" ||
    typeof value.revision !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value.revision) ||
    (value.blobHash !== undefined && (typeof value.blobHash !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value.blobHash))) ||
    typeof value.relativePath !== "string" || value.relativePath.length < 1 || value.relativePath.length > 1_024 ||
    value.relativePath.includes("\0") || value.relativePath.startsWith("/") || /^[A-Za-z]:/u.test(value.relativePath) ||
    value.relativePath.replaceAll("\\", "/").split("/").some((part) => part === "" || part === "." || part === "..") ||
    !Number.isSafeInteger(value.startLine) || value.startLine < 1 ||
    !Number.isSafeInteger(value.endLine) || value.endLine < value.startLine || value.endLine - value.startLine > 4_096 ||
    (value.symbol !== undefined && (value.symbol.length < 1 || value.symbol.length > 512 || value.symbol.includes("\0")))
  ) throw new ProjectCorpusConflictError("PROJECT_CORPUS_COMMAND_INVALID");
}

/** Reject invalid model-facing command and result identifiers with a command conflict. */
function identifier(value: string): void {
  if (!identifierValue(value)) throw new ProjectCorpusConflictError("PROJECT_CORPUS_COMMAND_INVALID");
}

/** Recognize bounded corpus identifiers, including namespaced references and slash-separated coordinates. */
function identifierValue(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value);
}
