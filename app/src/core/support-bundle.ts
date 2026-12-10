/** Define bounded diagnostic bundle preview and save outcomes; archive identity and selection hashes let export refer to the reviewed selection. */
/** Select one diagnostic neighborhood with explicit time, record, link-depth and segment limits. */
export interface SupportBundleScope {
  readonly diagnosticId: string;
  readonly windowMinutes?: number;
  readonly maxRecords?: number;
  readonly linkDepth?: number;
  readonly maxSegments?: number;
}

/** Describe the bounded archive and omitted content before export, including hashes that identify the reviewed bytes and selection. */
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

export type SupportBundlePreviewOutcome =
  | { readonly status: "ready"; readonly preview: SupportBundlePreview }
  | {
      readonly status: "refused";
      readonly reasonCode:
        | "SUPPORT_SCOPE_TOO_LARGE"
        | "SUPPORT_BUNDLE_TOO_LARGE"
        | "DIAGNOSTIC_RECORD_UNAVAILABLE";
      readonly exceeded?: readonly string[];
    };

export type SupportBundleSaveOutcome =
  | { readonly status: "cancelled" }
  | {
      readonly status: "created";
      readonly bytes: number;
      readonly sha256: string;
      readonly records: number;
      readonly omittedRecords: number;
    };

/** Request a preview only; the shell owns the separate user-directed archive save. */
export interface SupportBundleClientPort {
  preview(
    scope: SupportBundleScope,
    signal?: AbortSignal,
  ): Promise<SupportBundlePreviewOutcome>;
}
