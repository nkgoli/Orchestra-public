/** Shared wording for oversized model input. A saved transcript never authorizes a retry. */
export const REQUEST_SIZE_TITLE = "Model request too large";
export const REQUEST_SIZE_RETRY = "Work saved. Retry uses a fresh conversation with the same subagent.";

/** Match Orchestra's specific model input failure, never an unrelated 413, quota or sign-in error. */
export function isModelRequestTooLarge(reason?: string): boolean {
  return reason === "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE" ||
    reason === "PROVIDER_REQUEST_TOO_LARGE" || reason === "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE";
}
