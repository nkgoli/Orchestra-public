/** Validated source coordinates and deterministic retrieval ranking for an already-authorized project corpus. Search selects references; supplemental receipts describe bodies delivered to a specific attempt. */
import { canonicalize, type CanonicalValue } from "./action-hash.js";
import type { TrustLevel } from "./memory-record.js";

export const PROJECT_CORPUS_SEARCH_EVENT_SCHEMA = "orchestra.project-corpus.search.v1";
export const PROJECT_CORPUS_FETCH_EVENT_SCHEMA = "orchestra.project-corpus.fetch.v1";

const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u;

export type CorpusSourceKind =
  | "projectContext"
  | "projectMemory"
  | "requirementSet"
  | "plan"
  | "jira"
  | "evidence"
  | "artifact"
  | "attachment"
  | "repository"
  | "browserCapture"
  | "pdf"
  | "serenaReference";

export type CorpusRetrievalLane = "lexical" | "metadata" | "embedding" | "symbol";

export interface CorpusAggregateLocator {
  readonly kind: "aggregate";
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly eventPosition: string;
}

export interface CorpusRepositoryLocator {
  readonly kind: "repository";
  readonly revision: string;
  readonly blobHash: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbol?: string;
}

export interface CorpusPageLocator {
  readonly kind: "page";
  readonly artifactGeneration: string;
  readonly page: number;
  readonly region?: string;
}

export interface CorpusDocumentLocator {
  readonly kind: "document";
  readonly documentId: string;
  readonly versionId: string;
  readonly part?: string;
  readonly section?: string;
  readonly anchor?: string;
}

export type CorpusLocator =
  | CorpusAggregateLocator
  | CorpusRepositoryLocator
  | CorpusPageLocator
  | CorpusDocumentLocator;

/** Pin a source version and locator together with provenance, standing and optional trust; retrieval rank does not promote trust. */
export interface CorpusSourceReference {
  readonly memoryKey?: string;
  readonly sourceId: string;
  readonly sourceKind: CorpusSourceKind;
  readonly canonicalObjectId: string;
  readonly sourceVersion: string;
  readonly contentHash: string;
  readonly artifactRef: string;
  readonly provenanceRef: string;
  readonly classification: string;
  readonly locality: string;
  readonly locator: CorpusLocator;
  readonly sourceCreatedAt: string;
  readonly observedAt: string;
  readonly adapterVersion: string;
  readonly parserVersion: string;
  readonly standing: "current" | "superseded" | "disputed";
  /** Present for sources with an explicit trust floor, including agent memory. */
  readonly trust?: TrustLevel;
}

export interface CorpusSourceDocument {
  readonly reference: CorpusSourceReference;
  readonly body: string;
  /** Hash of the normalized delivered body; binary canonical sources may have a different contentHash. */
  readonly bodyHash?: string;
  /** Verified declaration/symbol names only. This is not a call graph. */
  readonly symbols?: readonly string[];
}

export interface ProjectCorpusQuery {
  readonly text: string;
  readonly resultLimit: number;
  readonly maxTokens: number;
  readonly sourceKinds?: readonly CorpusSourceKind[];
  /** Exact source coordinates chosen by the agent; no lexical match is required. */
  readonly canonicalObjectIds?: readonly string[];
}

export interface CorpusSearchResult {
  readonly resultId: string;
  readonly order: number;
  readonly source: CorpusSourceReference;
  readonly bodyHash: string;
  readonly tokenCount: number;
  readonly matchedTerms: number;
  readonly exactPhrase: boolean;
  readonly embeddingSimilarity: number;
  readonly symbolMatched: boolean;
  readonly inclusionReason: "exactPhrase" | "symbol" | "lexicalTerms" | "embedding" | "metadata";
}

/** Bind one delivered search result to its root context receipt, execution attempt and signed manifest chain. */
export interface CorpusSupplementalReceipt {
  readonly kind: "projectCorpusSupplementalReceipt";
  readonly receiptId: string;
  readonly sequence: number;
  readonly rootContextReceiptId: string;
  readonly rootContextReceiptHash: string;
  readonly priorSupplementalReceiptHash?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly workItemId: string;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly destination: string;
  readonly queryHash: string;
  readonly searchOperationId: string;
  readonly resultId: string;
  readonly source: CorpusSourceReference;
  readonly bodyHash: string;
  readonly tokenCount: number;
  readonly authorizationVersion: string;
  readonly laneVersions: readonly string[];
  readonly deliveredAt: string;
  readonly expiresAt: string;
  readonly manifestHash: string;
  readonly issuer: string;
  readonly keyId: string;
  readonly algorithm: "Ed25519";
  readonly signature: string;
}

/** Signal malformed corpus queries, source references or content digest declarations. */
export class ProjectCorpusInvariantError extends Error {
  override readonly name = "ProjectCorpusInvariantError";
}

/** Bound query text, result count and token budget, and normalize optional kind and exact-object filters. */
export function validateProjectCorpusQuery(value: ProjectCorpusQuery): ProjectCorpusQuery {
  const text = boundedText(value.text, 2_048, "corpus query");
  integer(value.resultLimit, 1, 20, "result limit");
  integer(value.maxTokens, 1, 16_384, "token limit");
  const sourceKinds = value.sourceKinds === undefined || value.sourceKinds.length === 0
    ? undefined
    : [...new Set(value.sourceKinds.map(sourceKind))].sort();
  const canonicalObjectIds = value.canonicalObjectIds === undefined ? undefined : [...new Set(value.canonicalObjectIds)].sort();
  if (canonicalObjectIds !== undefined) {
    integer(canonicalObjectIds.length, 1, 20, "canonical object filter");
    for (const id of canonicalObjectIds) if (!IDENTIFIER.test(id)) invalid("canonical object filter");
  }
  return {
    text,
    resultLimit: value.resultLimit,
    maxTokens: value.maxTokens,
    ...(sourceKinds === undefined ? {} : { sourceKinds }),
    ...(canonicalObjectIds === undefined ? {} : { canonicalObjectIds }),
  };
}

/** Rank authorized documents with lexical, symbol and local hashed-vector scores, then fit whole bodies into the result/token budget. Authorization must precede this call. */
export function rankAuthorizedCorpus(
  documents: readonly CorpusSourceDocument[],
  queryInput: ProjectCorpusQuery,
  digest: (preimage: string) => string,
  lanes: readonly CorpusRetrievalLane[] = ["lexical", "metadata", "embedding", "symbol"],
): readonly CorpusSearchResult[] {
  const query = validateProjectCorpusQuery(queryInput);
  const enabled = new Set(lanes);
  const terms = normalizedTerms(query.text);
  if (terms.length === 0) throw new ProjectCorpusInvariantError("corpus query has no searchable terms");
  const exact = query.text.trim().toLocaleLowerCase("en-US");
  const allowedKinds = query.sourceKinds === undefined ? undefined : new Set(query.sourceKinds);
  const candidates = documents.flatMap((document) => {
    validateCorpusSourceDocument(document);
    if (allowedKinds !== undefined && !allowedKinds.has(document.reference.sourceKind)) return [];
    const metadataMatched = query.canonicalObjectIds?.includes(document.reference.canonicalObjectId) === true;
    if (query.canonicalObjectIds !== undefined && !metadataMatched) return [];
    const normalized = document.body.toLocaleLowerCase("en-US");
    const matchedTerms = enabled.has("lexical")
      ? terms.filter((term) => normalized.includes(term)).length
      : 0;
    const exactPhrase = enabled.has("lexical") && normalized.includes(exact);

    const symbols = (document.symbols ?? repositorySymbols(document.reference))
      .map((value) => value.toLocaleLowerCase("en-US"));
    const symbolMatched = enabled.has("symbol") && symbols.some((symbol) =>
      terms.some((term) => symbol === term || symbol.includes(term))
    );
    const embeddingSimilarity = enabled.has("embedding")
      ? deterministicEmbeddingSimilarity(query.text, document.body)
      : 0;
    if (!metadataMatched && matchedTerms === 0 && !exactPhrase && !symbolMatched && embeddingSimilarity === 0) return [];
    const tokenCount = Math.max(1, Math.ceil(document.body.length / 4));
    return [{ document, metadataMatched, matchedTerms, exactPhrase, embeddingSimilarity, symbolMatched, tokenCount }];
  }).sort((left, right) =>
    Number(right.exactPhrase) - Number(left.exactPhrase) ||
    Number(right.symbolMatched) - Number(left.symbolMatched) ||
    right.matchedTerms - left.matchedTerms ||
    right.embeddingSimilarity - left.embeddingSimilarity ||
    left.document.reference.sourceId.localeCompare(right.document.reference.sourceId, "en") ||
    left.document.reference.sourceVersion.localeCompare(right.document.reference.sourceVersion, "en")
  );
  // Skip bodies that do not fit; never truncate a body while retaining its original content identity.
  const selected: CorpusSearchResult[] = [];
  let tokens = 0;
  for (const candidate of candidates) {
    if (selected.length >= query.resultLimit) break;
    if (candidate.tokenCount > query.maxTokens - tokens) continue;
    const order = selected.length + 1;
    const bodyHash = normalizeDigest(digest(candidate.document.body));
    if (candidate.document.bodyHash !== undefined && candidate.document.bodyHash !== bodyHash) {
      throw new ProjectCorpusInvariantError("corpus source body hash is invalid");
    }
    const resultPreimage = canonicalize({
      version: "project-corpus-result.v1",
      query: query as unknown as CanonicalValue,
      source: candidate.document.reference as unknown as CanonicalValue,
      bodyHash,
      order,
    });
    const resultDigest = normalizeDigest(digest(resultPreimage));
    selected.push({
      resultId: `corpus-result:${resultDigest.slice("sha256:".length, 48 + "sha256:".length)}`,
      order,
      source: structuredClone(candidate.document.reference),
      bodyHash,
      tokenCount: candidate.tokenCount,
      matchedTerms: candidate.matchedTerms,
      exactPhrase: candidate.exactPhrase,
      embeddingSimilarity: candidate.embeddingSimilarity,
      symbolMatched: candidate.symbolMatched,
      inclusionReason: candidate.metadataMatched ? "metadata" : candidate.exactPhrase
        ? "exactPhrase"
        : candidate.symbolMatched
          ? "symbol"
          : candidate.matchedTerms > 0
            ? "lexicalTerms"
            : "embedding",
    });
    tokens += candidate.tokenCount;
  }
  return selected;
}

/** Validate source metadata and bounded text/symbol declarations; body hash equality is checked during ranking. */
export function validateCorpusSourceDocument(document: CorpusSourceDocument): void {
  validateCorpusSourceReference(document.reference);
  boundedText(document.body, 256 * 1_024, "corpus source body");
  if (document.bodyHash !== undefined) sha256(document.bodyHash, "corpus source body hash");
  if (document.symbols !== undefined) {
    if (document.symbols.length > 2_048 || new Set(document.symbols).size !== document.symbols.length) {
      invalid("corpus source symbols");
    }
    for (const symbol of document.symbols) boundedText(symbol, 512, "corpus source symbol");
  }
}

/** Require source identity, digest syntax, provenance, timestamps, standing and the selected locator shape. */
export function validateCorpusSourceReference(reference: CorpusSourceReference): void {
  if (reference.memoryKey !== undefined && (reference.sourceKind !== "projectMemory" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(reference.memoryKey))) invalid("memory key");
  identifier(reference.sourceId, "source id");
  sourceKind(reference.sourceKind);
  identifier(reference.canonicalObjectId, "canonical object id");
  boundedText(reference.sourceVersion, 256, "source version");
  sha256(reference.contentHash, "content hash");
  identifier(reference.artifactRef, "artifact reference");
  identifier(reference.provenanceRef, "provenance reference");
  identifier(reference.classification, "classification");
  identifier(reference.locality, "locality");
  instant(reference.sourceCreatedAt);
  instant(reference.observedAt);
  identifier(reference.adapterVersion, "adapter version");
  identifier(reference.parserVersion, "parser version");
  if (!["current", "superseded", "disputed"].includes(reference.standing)) {
    throw new ProjectCorpusInvariantError("source standing is invalid");
  }
  if (
    reference.trust !== undefined &&
    ![
      "trusted_instruction",
      "authorized_data",
      "untrusted_data",
      "quarantined",
    ].includes(reference.trust)
  ) {
    throw new ProjectCorpusInvariantError("source trust is invalid");
  }
  locator(reference.locator);
}

/** Validate the coordinates of an aggregate, repository span, page or document; this does not resolve or open the source. */
function locator(value: CorpusLocator): void {
  if (value.kind === "aggregate") {
    identifier(value.aggregateType, "aggregate type");
    identifier(value.aggregateId, "aggregate id");
    integer(value.aggregateVersion, 1, Number.MAX_SAFE_INTEGER, "aggregate version");
    if (!/^(0|[1-9][0-9]*)$/u.test(value.eventPosition)) invalid("event position");
    return;
  }
  if (value.kind === "repository") {
    boundedText(value.revision, 256, "repository revision");
    boundedText(value.blobHash, 256, "repository blob hash");
    boundedText(value.relativePath, 1_024, "repository relative path");
    integer(value.startLine, 1, Number.MAX_SAFE_INTEGER, "start line");
    integer(value.endLine, value.startLine, Number.MAX_SAFE_INTEGER, "end line");
    if (value.symbol !== undefined) boundedText(value.symbol, 512, "symbol");
    return;
  }
  if (value.kind === "page") {
    identifier(value.artifactGeneration, "artifact generation");
    integer(value.page, 1, 1_000_000, "page");
    if (value.region !== undefined) boundedText(value.region, 512, "page region");
    return;
  }
  if (value.kind === "document") {
    identifier(value.documentId, "document id");
    boundedText(value.versionId, 256, "document version");
    if (value.part !== undefined) boundedText(value.part, 512, "document part");
    if (value.section !== undefined) boundedText(value.section, 512, "document section");
    if (value.anchor !== undefined) boundedText(value.anchor, 512, "document anchor");
    return;
  }
  invalid("corpus locator");
}

/** Use an optional repository symbol and path components as fallback search labels. */
function repositorySymbols(reference: CorpusSourceReference): readonly string[] {
  if (reference.locator.kind !== "repository") return [];
  return [
    ...(reference.locator.symbol === undefined ? [] : [reference.locator.symbol]),
    ...reference.locator.relativePath.split(/[/.\\-]/u).filter((value) => value.length >= 2),
  ];
}

/**
 * A deterministic, rebuildable local embedding lane. It is deliberately small and lexical-hash
 * based: it improves fuzzy ordering without introducing provider state or an authoritative index.
 */
function deterministicEmbeddingSimilarity(query: string, body: string): number {
  const left = hashedEmbedding(query);
  const right = hashedEmbedding(body);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    dot += left[index]! * right[index]!;
    leftNorm += left[index]! * left[index]!;
    rightNorm += right[index]! * right[index]!;
  }
  if (dot <= 0 || leftNorm === 0 || rightNorm === 0) return 0;
  return Math.round((dot / Math.sqrt(leftNorm * rightNorm)) * 1_000_000);
}

/** Map unique normalized terms into a fixed 64-bucket signed lexical vector without a model or external index. */
function hashedEmbedding(value: string): Int32Array {
  const vector = new Int32Array(64);
  for (const term of normalizedTerms(value)) {
    let hash = 2_166_136_261;
    for (const character of term) {
      hash ^= character.codePointAt(0)!;
      hash = Math.imul(hash, 16_777_619) >>> 0;
    }
    vector[hash % vector.length]! += (hash & 1) === 0 ? 1 : -1;
  }
  return vector;
}

/** Extract unique lowercase Unicode word terms in stable order for reproducible scoring. */
function normalizedTerms(value: string): readonly string[] {
  return [...new Set(value.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}_-]{2,64}/gu) ?? [])]
    .sort();
}

/** Admit only the corpus source families supported by the reference contract. */
function sourceKind(value: string): CorpusSourceKind {
  const kinds: readonly CorpusSourceKind[] = [
    "projectContext",
    "projectMemory", "requirementSet", "plan", "jira", "evidence", "artifact",
    "attachment", "repository", "browserCapture", "pdf", "serenaReference",
  ];
  if (!kinds.includes(value as CorpusSourceKind)) invalid("source kind");
  return value as CorpusSourceKind;
}

/** Accept a bare or prefixed SHA-256 digest and return its validated canonical prefix. */
function normalizeDigest(value: string): string {
  const normalized = value.startsWith("sha256:") ? value : `sha256:${value}`;
  sha256(normalized, "digest");
  return normalized;
}

/** Check the lowercase SHA-256 reference syntax; hashing belongs to the supplied digest implementation. */
function sha256(value: string, name: string): void {
  if (!DIGEST.test(value)) invalid(name);
}

/** Require a bounded corpus coordinate using the shared source-reference character set. */
function identifier(value: string, name: string): void {
  if (!IDENTIFIER.test(value)) invalid(name);
}

/** Reject empty, oversized or NUL-containing text and return its trimmed representation. */
function boundedText(value: string, maximum: number, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum || value.includes("\0")) {
    invalid(name);
  }
  return value.trim();
}

/** Require a string that Date.parse recognizes as a finite instant. */
function instant(value: string): void {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) invalid("instant");
}

/** Enforce inclusive safe-integer bounds for counts, versions and source coordinates. */
function integer(value: number, minimum: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) invalid(name);
}

/** Report the failing corpus field through the domain-specific invariant error. */
function invalid(name: string): never {
  throw new ProjectCorpusInvariantError(`${name} is invalid`);
}
