/** Export operational record validation, segment storage, trace queries and support-bundle construction for service composition. */
export {
  FileOperationalDiagnostics,
  OperationalDiagnosticRefused,
} from "./file-operational-diagnostics.js";
export type { FileOperationalDiagnosticsOptions } from "./file-operational-diagnostics.js";
export {
  DIAGNOSTIC_SCHEMA_VERSION,
  buildDiagnosticRecord,
} from "./diagnostic-record.js";
export type {
  DiagnosticBuildResult,
  DiagnosticRecordV1,
  DiagnosticRefusalReason,
  PathClass,
} from "./diagnostic-record.js";
export {
  DiagnosticSegmentStore,
  MAX_CLOSED_GENERATIONS,
  MAX_RECORD_AGE_MS,
  MAX_SEGMENT_AGE_MS,
  MAX_SEGMENT_BYTES,
  WRITER_QUOTA_BYTES,
  parseSegment,
} from "./diagnostic-segment-store.js";
export type {
  ParsedSegment,
  SegmentAppendOutcome,
  SegmentWriterNamespace,
} from "./diagnostic-segment-store.js";
export { DiagnosticTraceReader } from "./diagnostic-trace-reader.js";
export type {
  DiagnosticPlane,
  DiagnosticQuery,
  DiagnosticQueryOutcome,
  DiagnosticTraceReaderOptions,
  NormalizedDiagnosticRecord,
} from "./diagnostic-trace-reader.js";
export { exportSafeRecord } from "./diagnostic-record.js";
export {
  ABSOLUTE_LINK_DEPTH,
  ABSOLUTE_MAX_RECORDS,
  ABSOLUTE_MAX_SEGMENTS,
  ABSOLUTE_WINDOW_MINUTES,
  BUNDLE_CEILING_BYTES,
  BUNDLE_SCHEMA_VERSION,
  DEFAULT_LINK_DEPTH,
  DEFAULT_MAX_RECORDS,
  DEFAULT_MAX_SEGMENTS,
  DEFAULT_WINDOW_MINUTES,
  INCLUDED_CATEGORIES,
  OMITTED_CATEGORIES,
  SupportBundleBuilder,
} from "./support-bundle.js";
export type {
  SupportBundleBuilderOptions,
} from "./support-bundle.js";
