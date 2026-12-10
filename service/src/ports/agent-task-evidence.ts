/** Separates runtime artifact references from authoritative Task evidence. Terminal provider success triggers collection; it does not itself prove checks or workspace results. */
import type {
  AgentReceiptBinding,
  AgentTaskBinding,
  AgentTaskManifest,
  AgentTaskResultEvidence,
} from "../domain/index.js";

/** Describes a runtime-reported artifact by reference and integrity metadata for subsequent evidence collection. */
export interface AgentRuntimeArtifactEvidence {
  readonly artifactRef: string;
  readonly kind: string;
  readonly mediaType: string;
  readonly digest: string;
  readonly sizeBytes: number;
}

/**
 * Orchestra-owned evidence capture invoked after a runtime reports terminal success.
 * Implementations inspect the fenced worktree and canonical check/artifact stores;
 * provider prose is never accepted as result evidence (FR-RUNTIME-004/009).
 */
export interface AgentTaskEvidenceCollectorPort {
  /** Captures result evidence for the terminal session and input, using the fenced binding and canonical stores. */
  collect(input: {
    readonly sessionId: string;
    readonly inputId: string;
    readonly binding: AgentTaskBinding;
    readonly receipt: AgentReceiptBinding;
    readonly manifest: AgentTaskManifest;
    readonly runtimeArtifacts: readonly AgentRuntimeArtifactEvidence[];
  }): Promise<AgentTaskResultEvidence>;
}
