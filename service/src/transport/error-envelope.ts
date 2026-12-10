/** Construct content-free HTTP problem responses with request and diagnostic correlation. */
/** Stable wire shape for failures; retryability is explicit rather than inferred from HTTP status. */
export interface HttpErrorEnvelope {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly code: string;
  readonly correlationId: string;
  readonly retryable: boolean;
  readonly requestId: string;
  readonly diagnosticId?: string;
}

/** Attach stable identifiers without granting retries; a separate typed recovery policy must authorize replay. */
export function httpErrorEnvelope(
  status: number,
  code: string,
  title: string,
  requestId: string,
  correlationId: string,
  diagnosticId?: string,
): HttpErrorEnvelope {
  return {
    type: `urn:orchestra:problem:${code.toLowerCase()}`,
    title,
    status,
    code,
    correlationId,
    retryable: false,
    requestId,
    ...(diagnosticId === undefined ? {} : { diagnosticId }),
  };
}
