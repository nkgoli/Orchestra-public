import { isDeepStrictEqual } from "node:util";
/** Project corpus fixture separates discovery/resolution from explicit authorization and configurable lane availability. */

/** Hold source documents, denial rules, lane metadata, and operation observations in memory. */
export class FakeProjectCorpusCapability {
  documents = [];
  deniedSourceIds = new Set();
  unavailable = false;
  unavailableSources = [];
  observations = [];
  /** Collect listed documents and the configured unavailable-source notices matching requested kinds. */
  async collect(authority, sourceKinds) {
    return { documents: await this.list(authority, sourceKinds),
      unavailableSources: structuredClone(this.unavailableSources.filter((source) =>
        sourceKinds === undefined || sourceKinds.includes(source.sourceKind))) };
  }
  laneProjection = {
    available: ["lexical", "metadata"],
    unavailable: ["embedding", "symbol"],
    versions: ["lexical:v1", "metadata:v1"],
  };

  /** Append a detached source document and return the fake for fixture chaining. */
  add(document) {
    this.documents.push(structuredClone(document));
    return this;
  }

  /** Mark a source ID denied for later explicit authorization checks. */
  deny(sourceId) {
    this.deniedSourceIds.add(sourceId);
    return this;
  }

  /** Record discovery and filter by project locality and optional source kinds; denial/classification checks are separate. */
  async list(authority, sourceKinds) {
    this.observations.push({
      operation: "list",
      authority: structuredClone(authority),
      sourceKinds: sourceKinds === undefined ? undefined : structuredClone(sourceKinds),
    });
    if (this.unavailable) throw new Error("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    const requested = sourceKinds === undefined ? undefined : new Set(sourceKinds);
    return this.documents
      .filter(({ reference }) =>
        reference.locality === `project:${authority.projectId}` &&
        (requested === undefined || requested.has(reference.sourceKind)))
      .map((document) => structuredClone(document));
  }

  /** Resolve an exact project-local source ID, version, and content hash, without authorizing it. */
  async resolve(authority, reference) {
    this.observations.push({ operation: "resolve", authority: structuredClone(authority), sourceId: reference.sourceId });
    if (this.unavailable) throw new Error("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    const found = this.documents.find(({ reference: candidate }) =>
      candidate.locality === `project:${authority.projectId}` &&
      candidate.sourceId === reference.sourceId &&
      candidate.sourceVersion === reference.sourceVersion &&
      candidate.contentHash === reference.contentHash
    );
    return found === undefined ? undefined : structuredClone(found);
  }

  /** Return configured lane availability or the scripted source-unavailable failure. */
  async lanes(authority) {
    this.observations.push({ operation: "lanes", authority: structuredClone(authority) });
    if (this.unavailable) throw new Error("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    return structuredClone(this.laneProjection);
  }

  /** Resolve a project-local locator, discovering an omitted blob hash from its configured immutable document. */
  async verifyRepositoryReference(authority, candidate) {
    this.observations.push({ operation: "verifyRepositoryReference", authority: structuredClone(authority), candidate: structuredClone(candidate) });
    if (this.unavailable) throw new Error("PROJECT_CORPUS_SOURCE_UNAVAILABLE");
    const found = this.documents.find(({ reference }) =>
      reference.sourceKind === "serenaReference" &&
      reference.locality === `project:${authority.projectId}` &&
      isDeepStrictEqual(reference.locator, { ...candidate, blobHash: candidate.blobHash ?? reference.locator.blobHash })
    );
    return found === undefined ? undefined : structuredClone(found);
  }

  /** Check explicit denial, project locality, and classification membership for the supplied reference. */
  async authorize(authority, reference) {
    this.observations.push({ operation: "authorize", authority: structuredClone(authority), sourceId: reference.sourceId });
    return !this.deniedSourceIds.has(reference.sourceId) &&
      reference.locality === `project:${authority.projectId}` &&
      authority.classifications.includes(reference.classification);
  }
}
