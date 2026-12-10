/** Defines bounded diagnostic export previews and build outcomes. Selection and archive hashes bind the reviewed scope; product data and credentials are excluded categories. */
export const SUPPORT_BUNDLE_OMITTED_CATEGORIES: readonly string[] = [
  "eventStoreDatabases",
  "projectDefinitions",
  "workspaces",
  "artifacts",
  "prompts",
  "chatAndTranscripts",
  "providerAndModelContent",
  "credentials",
  "environment",
  "accountNames",
  "absolutePaths",
  "rawConfiguration",
  "standardOutputAndError",
  "screenshots",
  "domSnapshots",
  "hiddenReasoning",
  "crashDumps",
];

export const SUPPORT_BUNDLE_INCLUDED_CATEGORIES: readonly string[] = [
  "schemaAndVersionManifest",
  "buildIdentities",
  "osVersionClass",
  "componentReadinessCodes",
  "selectedTraceRecords",
  "dropAndRotationCounters",
  "fileHashesAndByteCounts",
];

/** Anchors export to a diagnostic record with explicit limits on time, records, links and segments. */
export interface SupportBundleScope {
  readonly diagnosticId: string;
  readonly windowMinutes?: number;
  readonly maxRecords?: number;
  readonly linkDepth?: number;
  readonly maxSegments?: number;
}

/** Describes the selected evidence and exact prospective archive before export is requested. */
export interface SupportBundlePreview {
  readonly diagnosticId: string;
  readonly traceId?: string;
  readonly from: string;
  readonly to: string;
  readonly windowMinutes: number;
  readonly maxRecords: number;
  readonly linkDepth: number;
  readonly maxSegments: number;
  readonly records: number;
  readonly omittedRecords: number;
  readonly segments: number;
  readonly archiveBytes: number;
  readonly archiveSha256: string;
  readonly selectionSha256: string;
  readonly previewedAt: string;
  readonly includedCategories: readonly string[];
  readonly omittedCategories: readonly string[];
  readonly retentionNotice: string;
}

/** Reports a reviewable bundle preview or the specific availability or size refusal. */
export type SupportBundlePreviewOutcome =
  | { readonly status: "ready"; readonly preview: SupportBundlePreview }
  | {
      readonly status: "refused";
      readonly reasonCode: "SUPPORT_SCOPE_TOO_LARGE";
      readonly exceeded: readonly string[];
    }
  | {
      readonly status: "refused";
      readonly reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE";
    }
  | {
      readonly status: "refused";
      readonly reasonCode: "SUPPORT_BUNDLE_TOO_LARGE";
    };

/** Returns archive bytes and integrity metadata, or rejects unavailable, oversized or changed scope. */
export type SupportBundleBuildOutcome =
  | {
      readonly status: "built";
      readonly archiveBase64: string;
      readonly bytes: number;
      readonly sha256: string;
      readonly records: number;
      readonly omittedRecords: number;
    }
  | {
      readonly status: "refused";
      readonly reasonCode:
        | "SUPPORT_SCOPE_TOO_LARGE"
        | "SUPPORT_SCOPE_CHANGED"
        | "SUPPORT_BUNDLE_TOO_LARGE"
        | "DIAGNOSTIC_RECORD_UNAVAILABLE";
      readonly exceeded?: readonly string[];
    };
