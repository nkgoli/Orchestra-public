/** Defines restricted operational records and bounded trace queries. Correlation coordinates support investigation without including product content or raw runtime output. */
export type OperationalDiagnosticSeverity = "info" | "warning" | "error";

/**
 * Restricted operational facts only. Product content, credentials, headers, URLs, local
 * paths, prompts, provider payloads, and stack traces have no representation here.
 */
export interface OperationalDiagnosticEvent {
  readonly severity: OperationalDiagnosticSeverity;
  readonly code: string;
  readonly reasonCode?: string;
  readonly stage?: string;
  readonly subsystem?:
    | "artifact"
    | "collaboration"
    | "factory"
    | "http"
    | "ledger"
    | "provider"
    | "realtime"
    | "runner"
    | "runtime"
    | "scheduler"
    | "sidecar"
    | "storage"
    | "toolGateway"
    | "upgrade";
  readonly instanceId?: string;
  readonly operationId?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly routeId?: string;
  readonly method?: string;
  readonly statusCode?: number;
  readonly processId?: number;
  readonly retryable?: boolean;

  // ADR-069 §3 — causality. Added additively: every field is optional, so the existing
  // call sites keep compiling and a caller adopts tracing when it has a trace to carry.
  //
  // `traceId` is the identifier already on the frozen event envelope. It is never minted
  // here; a diagnostic borrows the journey's identity so a record and the domain event it
  // describes can be joined. `diagnosticId` on the receipt identifies one record and is
  // what a user-visible error quotes — the two are different objects and neither
  // substitutes for the other.
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  /** Bounded asynchronous links. Best-effort: may be absent after restart or retention. */
  readonly linkedSpanIds?: readonly string[];
  readonly causationId?: string;

  // ADR-069 §2 — opaque domain coordinates, so a record can be navigated back to the
  // canonical event, attempt, or turn. Identifiers only; never titles or bodies.
  readonly projectId?: string;
  readonly channelId?: string;
  readonly workItemId?: string;
  readonly runId?: string;
  readonly attemptId?: string;
  readonly assignmentGeneration?: string;
  readonly runtimeSessionId?: string;
  readonly runtimeTurnId?: string;

  readonly outcome?:
    | "started"
    | "succeeded"
    | "failed"
    | "refused"
    | "cancelled"
    | "timedOut"
    | "degraded"
    | "dropped";
  readonly recommendedActionCode?: string;
  readonly durationMs?: number;
  readonly counters?: Readonly<Record<string, number>>;
  readonly buildId?: string;
}

/** Returns the individual record identity that user-visible failures can cite. */
export interface OperationalDiagnosticReceipt {
  readonly diagnosticId: string;
}

/** Records structured operational facts through the configured diagnostic sink. */
export interface OperationalDiagnosticsPort {
  /** Optional second source for exact Task timing reads, independent of noisy trace rotation. */
  readonly taskTiming?: DiagnosticTraceQueryPort;
  /** Persists an admitted diagnostic event and returns its record identity. */
  record(
    event: OperationalDiagnosticEvent,
  ): Promise<OperationalDiagnosticReceipt>;
}

/**
 * The trace query contract (ADR-069 §7).
 *
 * Declared here rather than beside the file reader because the transport depends on it and
 * an infrastructure implementation satisfies it — the same direction every other port
 * runs. Putting it in infrastructure would make the HTTP layer depend on the storage
 * layer, which ADR-008's boundaries reject.
 */
export type DiagnosticPlane = "v1" | "legacyDesktop";

/** Normalizes supported diagnostic formats with a safe segment basename and correlation fields. */
export interface NormalizedDiagnosticRecord {
  readonly plane: DiagnosticPlane;
  readonly component: string;
  /** Safe segment basename only; never an absolute or data-root-relative path. */
  readonly sourceSegment: string;
  readonly sequence: number;
  readonly observedAt: string;
  readonly diagnosticId?: string;
  readonly code?: string;
  readonly severity?: string;
  readonly traceId?: string;
  readonly correlationId?: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Selects bounded diagnostic evidence; agent project scope must be derived from current authority. */
export interface DiagnosticQuery {
  /** Internal agent reads derive this from current authority, never caller input. */
  readonly projectId?: string;
  readonly workItemId?: string;
  readonly attemptId?: string;
  readonly includeRelated?: boolean;
  readonly diagnosticId?: string;
  readonly requestId?: string;
  /** Matches `traceId` on v1 records and `correlationId` on legacy desktop records. */
  readonly traceId?: string;
  readonly component?: "desktop" | "sidecar";
  readonly severity?: string;
  readonly code?: string;
  /** Internal snapshot for one Task only. Prioritize recent measurements, without links or pagination. */
  readonly recentTaskCodes?: readonly string[];
  readonly from?: string;
  readonly to?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** Distinguishes an available result, including scan truncation, from unavailable retained evidence. */
export type DiagnosticQueryOutcome =
  | {
      readonly status: "ok";
      readonly records: readonly NormalizedDiagnosticRecord[];
      readonly nextCursor?: string;
      readonly scanned: number;
      readonly truncatedScan: boolean;
      readonly omittedUnsafeRecords?: number;
    }
  | {
      readonly status: "unavailable";
      readonly reasonCode: "DIAGNOSTIC_RECORD_UNAVAILABLE";
    };

/** Provides trace access without coupling application or transport code to diagnostic storage. */
export interface DiagnosticTraceQueryPort {
  /** Returns matching normalized records and scan completeness within the query limits. */
  query(query: DiagnosticQuery): Promise<DiagnosticQueryOutcome>;
}
