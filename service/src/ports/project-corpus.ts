/** Defines authorized corpus enumeration, exact-reference reads and signed retrieval evidence. Repository access uses the bound Task or project workspace, not a conversation directory. */
import type {
  CorpusRepositoryLocator,
  CorpusRetrievalLane,
  CorpusSourceDocument,
  CorpusSourceKind,
  CorpusSourceReference,
} from "../domain/index.js";
import type { ProjectInputAttachmentReference } from "./project-input-attachment.js";

/** Carries the current agent and attempt scope plus the exact workspace and input versions admitted for retrieval. */
export interface ProjectCorpusAuthorityContext {
  readonly tenantId: string;
  readonly projectId: string;
  readonly workItemId: string;
  readonly logicalAgentId: string;
  readonly attemptId: string;
  readonly classifications: readonly string[];
  /** Exact attempt workspace selected by the Project Lead-authored Task activation. */
  readonly workspaceRoot?: string;
  /** Project reads, including local read-in-place Tasks, resolve the bound repository rather than scratch. */
  readonly repositoryScope?: "project";
  readonly findingsSources?: readonly import("./managed-work.js").FindingsSource[];
  /** Exact immutable attachment versions admitted to this Task. */
  readonly inputAttachments?: readonly ProjectInputAttachmentReference[];
}

/** Reports available retrieval lanes separately from unavailable ones and their version evidence. */
export interface ProjectCorpusLaneProjection {
  readonly available: readonly CorpusRetrievalLane[];
  readonly unavailable: readonly CorpusRetrievalLane[];
  readonly versions: readonly string[];
}

/** Exact local source selector; only requests may omit a blob hash for native discovery. Stored locators always include it. */
export type ProjectCorpusRepositorySelector = Omit<CorpusRepositoryLocator, "blobHash"> & {
  readonly blobHash?: string;
};

/** Resolves source documents under caller-provided authority without widening repository or attachment scope. */
export interface ProjectCorpusSourcePort {
  /** Read available sources and explicitly report unavailable source families. */
  collect?(
    authority: ProjectCorpusAuthorityContext,
    sourceKinds?: readonly CorpusSourceKind[],
  ): Promise<ProjectCorpusCollection>;
  /** Enumerates available documents from the requested source families. */
  list(
    authority: ProjectCorpusAuthorityContext,
    sourceKinds?: readonly CorpusSourceKind[],
  ): Promise<readonly CorpusSourceDocument[]>;
  /** Loads the exact referenced document under current corpus authority. */
  resolve(
    authority: ProjectCorpusAuthorityContext,
    reference: CorpusSourceReference,
  ): Promise<CorpusSourceDocument | undefined>;
  /** Observes retrieval-lane availability without treating a missing lane as an empty corpus. */
  lanes?(authority: ProjectCorpusAuthorityContext): Promise<ProjectCorpusLaneProjection>;
  /** Resolve one exact repository span, discovering an omitted blob identity before minting its complete citation. */
  verifyRepositoryReference?(
    authority: ProjectCorpusAuthorityContext,
    candidate: ProjectCorpusRepositorySelector,
  ): Promise<CorpusSourceDocument | undefined>;
}

/** Returns available source documents alongside explicit source-family failures. */
export interface ProjectCorpusCollection {
  readonly documents: readonly CorpusSourceDocument[];
  readonly unavailableSources: readonly ProjectCorpusSourceFailure[];
}

/** Distinguishes unavailable repository access from a repository exceeding retrieval bounds. */
export interface ProjectCorpusSourceFailure {
  readonly sourceKind: "repository";
  readonly reasonCode: "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" | "PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED";
}

/** Checks disclosure of one source reference against the current retrieval authority. */
export interface ProjectCorpusAuthorizationPort {
  /** Authorizes the referenced source without changing the caller's retrieval scope. */
  authorize(
    authority: ProjectCorpusAuthorityContext,
    reference: CorpusSourceReference,
  ): Promise<boolean>;
}

/** Signs and verifies corpus receipt preimages using an identified Ed25519 key. */
export interface ProjectCorpusSignerPort {
  readonly algorithm: "Ed25519";
  readonly issuer: string;
  readonly keyId: string;
  /** Signs the supplied canonical receipt preimage. */
  sign(preimage: string): string;
  /** Checks a receipt signature against the configured corpus signing key. */
  verify(preimage: string, signature: string): boolean;
}
