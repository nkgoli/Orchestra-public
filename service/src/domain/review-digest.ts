/** Digest context binds bounded review summaries to exact source and authorization generations. */
/** Independent limits used by digest compilers for items, estimated tokens, rendered text and evidence references. */
export interface DecisionDigestBudget {
  readonly maxItems: number;
  readonly maxTokens: number;
  readonly maxTextCharacters: number;
  readonly maxEvidenceRefs: number;
}

/** Inclusive source-sequence interval used to distinguish included evidence from omitted coverage. */
export interface CoverageRange {
  readonly firstSequence: number;
  readonly lastSequence: number;
}

/** Immutable digest coordinates admitted into an ordinary context receipt. */
export interface DecisionDigestContextBinding {
  readonly contextForm: "digest";
  readonly digestId: string;
  readonly schemaVersion: string;
  readonly policyVersion: string;
  readonly sourceGeneration: number;
  readonly compilerVersion: string;
  readonly canonicalDigestHash: string;
  readonly renderedDigestHash: string;
  readonly coveredAuthorizedSourceHash: string;
  readonly subjectVersion: string;
  readonly authorizationGeneration: number;
  readonly includedFindingGenerations: readonly {
    readonly findingId: string;
    readonly generation: number;
  }[];
  readonly includedCoverage: readonly CoverageRange[];
  readonly omittedCoverage: readonly CoverageRange[];
  readonly budget: DecisionDigestBudget;
  readonly truncationReason?: "itemBudget" | "tokenBudget" | "textBudget" | "evidenceBudget";
  readonly fullArtifactRoute: string;
  readonly placement: string;
}
