/** Adapt canonical project projections into corpus documents and exact citations. Context fragments preserve whole-section identity, and retrieval rechecks current versions and content instead of trusting provider history. */
import {
  canonicalize,
  type CanonicalValue,
  type CorpusSourceDocument,
  type CorpusSourceKind,
  type CorpusSourceReference,
  type PlanVersionState,
  type ProjectJiraProjection,
  type RequirementSetState,
} from "../../domain/index.js";
import type {
  ManagerProjectMemoryItem,
  ManagerProjectContext,
  ProjectCorpusAuthorityContext,
  ProjectCorpusLaneProjection,
  ProjectCorpusSourcePort,
} from "../../ports/index.js";
import { projectContextFragments } from "./project-context-retrieval.js";

export interface ProjectCorpusCanonicalProjection {
  readonly context?: ManagerProjectContext;
  readonly observedAt: string;
  readonly eventPosition: string;
  readonly memory: readonly ManagerProjectMemoryItem[];
  readonly requirementSets: readonly RequirementSetState[];
  readonly plans: readonly PlanVersionState[];
  readonly jira: ProjectJiraProjection;
}

const CANONICAL_SOURCE_KINDS = new Set<CorpusSourceKind>([
  "projectContext",
  "projectMemory",
  "requirementSet",
  "plan",
  "jira",
]);

/** Expose authorized canonical projections as versioned, content-bound corpus documents. */
export class ProjectCorpusProjectionSource implements ProjectCorpusSourcePort {
  readonly #load: (projectId: string, authority: ProjectCorpusAuthorityContext, sourceKinds?: readonly CorpusSourceKind[]) => Promise<ProjectCorpusCanonicalProjection>;
  readonly #digest: (value: string) => string;

  /** Retain the authority-aware projection loader and digest implementation. */
  constructor(input: {
    readonly load: (projectId: string, authority: ProjectCorpusAuthorityContext, sourceKinds?: readonly CorpusSourceKind[]) => Promise<ProjectCorpusCanonicalProjection>;
    readonly digest: (value: string) => string;
  }) {
    this.#load = input.load;
    this.#digest = input.digest;
  }

  /** Build requested context, memory, accepted requirement/plan and Jira documents, skipping unsupported source kinds. */
  async list(
    authority: ProjectCorpusAuthorityContext,
    sourceKinds?: readonly CorpusSourceKind[],
  ): Promise<readonly CorpusSourceDocument[]> {
    const requested = requestedSourceKinds(sourceKinds);
    if (requested !== undefined && !sourceKindsOverlap(requested, CANONICAL_SOURCE_KINDS)) return [];
    const projection = await this.#load(authority.projectId, authority, sourceKinds);
    const documents: CorpusSourceDocument[] = [];
    if (sourceKindRequested(requested, "projectContext") && projection.context !== undefined) {
      const sectionVersions = new Map<string, string>();
      for (const part of projectContextFragments(projection.context)) {
        const sourceVersion = sectionVersions.get(part.section) ?? normalizedDigest(this.#digest(part.completeBody));
        sectionVersions.set(part.section, sourceVersion);
        const body = canonicalize({ section: part.section, part: part.part, partCount: part.partCount,
          sectionHash: sourceVersion, jsonFragment: part.fragment });
        const contentHash = normalizedDigest(this.#digest(body));
        const sourceId = normalizedDigest(this.#digest(canonicalize({ projectId: authority.projectId,
          canonicalObjectId: part.canonicalObjectId, sourceVersion, contentHash }))).slice(7, 55);
        documents.push({ body, bodyHash: contentHash, reference: {
          sourceId: `corpus-source:${sourceId}`, sourceKind: "projectContext",
          canonicalObjectId: part.canonicalObjectId, sourceVersion, contentHash,
          artifactRef: part.canonicalObjectId, provenanceRef: `project:${authority.projectId}`,
          classification: "internal", locality: `project:${authority.projectId}`,
          locator: { kind: "document", documentId: `context:${part.section}`, versionId: sourceVersion,
            part: String(part.part), section: part.section },
          sourceCreatedAt: projection.observedAt, observedAt: projection.observedAt,
          adapterVersion: "project-context:v1", parserVersion: "canonical-json-fragment:v1", standing: "current",
        } });
      }
    }
    if (sourceKindRequested(requested, "projectMemory")) {
      for (const memory of projection.memory) {
        documents.push(this.#document({
          authority,
          sourceKind: "projectMemory",
          canonicalObjectId: memory.recordId,
          sourceVersion: String(memory.version),
          body: memory.content,
          classification: memory.classification,
          provenanceRef: safeRef(memory.provenance.sourceRef, this.#digest),
          aggregateType: memory.origin === "orchestraObserved"
            ? "project_observed_memory"
            : "memory_record",
          aggregateVersion: memory.version,
          eventPosition: projection.eventPosition,
          sourceCreatedAt: memory.freshness,
          observedAt: projection.observedAt,
          standing: memory.epistemic === "disputed" ? "disputed" : "current",
          trust: memory.trust,
          ...(memory.agentKey === undefined ? {} : { memoryKey: memory.agentKey }),
        }));
      }
    }
    if (sourceKindRequested(requested, "requirementSet")) {
      for (const state of projection.requirementSets) {
        const accepted = state.acceptedHead === undefined
          ? undefined
          : state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
        if (accepted === undefined) continue;
        documents.push(this.#document({
          authority,
          sourceKind: "requirementSet",
          canonicalObjectId: state.id,
          sourceVersion: accepted.id,
          body: canonicalize(accepted as unknown as CanonicalValue),
          classification: "internal",
          provenanceRef: `requirement-version:${accepted.id}`,
          aggregateType: "requirement_set",
          aggregateVersion: state.version,
          eventPosition: projection.eventPosition,
          sourceCreatedAt: accepted.createdAt,
          observedAt: projection.observedAt,
          standing: "current",
        }));
      }
    }
    if (sourceKindRequested(requested, "plan")) {
      for (const state of projection.plans) {
        const accepted = state.acceptedHead === undefined
          ? undefined
          : state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
        if (accepted === undefined) continue;
        documents.push(this.#document({
          authority,
          sourceKind: "plan",
          canonicalObjectId: state.id,
          sourceVersion: accepted.id,
          body: canonicalize(accepted as unknown as CanonicalValue),
          classification: "internal",
          provenanceRef: `plan-version:${accepted.id}`,
          aggregateType: "plan_version",
          aggregateVersion: state.version,
          eventPosition: projection.eventPosition,
          sourceCreatedAt: accepted.proposedAt,
          observedAt: projection.observedAt,
          standing: "current",
        }));
      }
    }
    if (sourceKindRequested(requested, "jira")) {
      for (const item of projection.jira.items) {
        documents.push(this.#document({
          authority,
          sourceKind: "jira",
          canonicalObjectId: item.id,
          sourceVersion: String(item.version),
          body: canonicalize({ ...item, ...(item.overlay === undefined ? {} : { overlay: {
            kind: item.overlay.kind, reason: item.overlay.reason, startedAt: item.overlay.startedAt,
          } }) } as unknown as CanonicalValue),
          classification: "internal",
          provenanceRef: `work-item:${item.id}`,
          aggregateType: "workItem",
          aggregateVersion: item.version,
          eventPosition: projection.jira.asOfPosition,
          sourceCreatedAt: projection.observedAt,
          observedAt: projection.observedAt,
          standing: "current",
        }));
      }
    }
    return documents.sort((left, right) => left.reference.sourceId.localeCompare(right.reference.sourceId, "en"));
  }

  /** Re-read current content/version identity and preserve an earlier citation when only observation coordinates differ. */
  async resolve(authority: ProjectCorpusAuthorityContext, reference: CorpusSourceReference) {

    const document = (await this.list(authority, [reference.sourceKind])).find((candidate) =>
      candidate.reference.sourceId === reference.sourceId &&
      candidate.reference.sourceVersion === reference.sourceVersion &&
      candidate.reference.contentHash === reference.contentHash
    );
    if (document === undefined) return undefined;
    if (reference.sourceKind === "projectContext") {
      const comparable = { ...document.reference, observedAt: reference.observedAt, sourceCreatedAt: reference.sourceCreatedAt };
      if (canonicalize(comparable as unknown as CanonicalValue) === canonicalize(reference as unknown as CanonicalValue)) {
        return { ...document, reference: structuredClone(reference) };
      }
    }
    if (
      document.reference.locator.kind === "aggregate" &&
      reference.locator.kind === "aggregate"
    ) {
      const comparableReference = {
        ...document.reference,
        observedAt: reference.observedAt,
        ...(reference.sourceKind === "jira" ? { sourceCreatedAt: reference.sourceCreatedAt } : {}),
        locator: {
          ...document.reference.locator,
          eventPosition: reference.locator.eventPosition,
        },
      };
      if (
        canonicalize(comparableReference as unknown as CanonicalValue) ===
          canonicalize(reference as unknown as CanonicalValue)
      ) {
        // Observation time and the project feed high-water mark are not canonical
        // aggregate identity. Preserve the exact committed search citation while its
        // current aggregate version, standing, classification, and bytes still match.
        return { ...document, reference: structuredClone(reference) };
      }
    }
    return document;
  }

  /** Advertise the deterministic retrieval lanes available for canonical project documents. */
  async lanes(_authority: ProjectCorpusAuthorityContext): Promise<ProjectCorpusLaneProjection> {
    return {
      available: ["lexical", "metadata", "embedding", "symbol"],
      unavailable: [],
      versions: ["lexical:v1", "metadata:v1", "embedding:hash64-v1", "symbol:verified-declaration-v1"],
    };
  }

  /** Bind canonical aggregate identity, version and body hash into a project-scoped source reference. */
  #document(input: {
    readonly memoryKey?: string;
    readonly authority: ProjectCorpusAuthorityContext;
    readonly sourceKind: CorpusSourceKind;
    readonly canonicalObjectId: string;
    readonly sourceVersion: string;
    readonly body: string;
    readonly classification: string;
    readonly provenanceRef: string;
    readonly aggregateType: string;
    readonly aggregateVersion: number;
    readonly eventPosition: string;
    readonly sourceCreatedAt: string;
    readonly observedAt: string;
    readonly standing: "current" | "disputed";
    readonly trust?: ManagerProjectMemoryItem["trust"];
  }): CorpusSourceDocument {
    const contentHash = normalizedDigest(this.#digest(input.body));
    const sourceIdDigest = normalizedDigest(this.#digest(canonicalize({
      projectId: input.authority.projectId,
      sourceKind: input.sourceKind,
      canonicalObjectId: input.canonicalObjectId,
      sourceVersion: input.sourceVersion,
      contentHash,
    }))).slice("sha256:".length, "sha256:".length + 48);
    return {
      reference: {
        ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
        sourceId: `corpus-source:${sourceIdDigest}`,
        sourceKind: input.sourceKind,
        canonicalObjectId: input.canonicalObjectId,
        sourceVersion: input.sourceVersion,
        contentHash,
        artifactRef: `${input.sourceKind}:${safeIdentifier(input.canonicalObjectId, this.#digest)}`,
        provenanceRef: input.provenanceRef,
        classification: input.classification,
        locality: `project:${input.authority.projectId}`,
        locator: {
          kind: "aggregate",
          aggregateType: input.aggregateType,
          aggregateId: input.canonicalObjectId,
          aggregateVersion: input.aggregateVersion,
          eventPosition: input.eventPosition,
        },
        sourceCreatedAt: input.sourceCreatedAt,
        observedAt: input.observedAt,
        adapterVersion: "project-feed:v1",
        parserVersion: "canonical-json:v1",
        standing: input.standing,
        ...(input.trust === undefined ? {} : { trust: input.trust }),
      },
      body: input.body,
      bodyHash: contentHash,
    };
  }
}

/** Preserve omitted source filters as unrestricted while deduplicating an explicit selection. */
function requestedSourceKinds(sourceKinds?: readonly CorpusSourceKind[]): ReadonlySet<CorpusSourceKind> | undefined {
  return sourceKinds === undefined ? undefined : new Set(sourceKinds);
}

/** Apply the optional source-kind filter without interpreting document contents. */
function sourceKindRequested(
  requested: ReadonlySet<CorpusSourceKind> | undefined,
  sourceKind: CorpusSourceKind,
): boolean {
  return requested === undefined || requested.has(sourceKind);
}

/** Avoid loading projections when the requested kinds cannot be served by this adapter. */
function sourceKindsOverlap(
  requested: ReadonlySet<CorpusSourceKind>,
  supported: ReadonlySet<CorpusSourceKind>,
): boolean {
  for (const sourceKind of requested) if (supported.has(sourceKind)) return true;
  return false;
}

/** Retain bounded provenance references or replace unsupported spelling with a content-derived opaque reference. */
function safeRef(value: string, digest: (value: string) => string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value)
    ? value
    : `provenance:${normalizedDigest(digest(value)).slice("sha256:".length)}`;
}

/** Use bounded canonical identifiers directly and hash other spellings for artifact references. */
function safeIdentifier(value: string, digest: (value: string) => string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(value)
    ? value
    : normalizedDigest(digest(value)).slice("sha256:".length);
}

/** Normalize the injected digest prefix for consistent reference construction. */
function normalizedDigest(value: string): string {
  return value.startsWith("sha256:") ? value : `sha256:${value}`;
}
