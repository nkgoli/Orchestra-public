/** UI-157/FR-RUNTIME-009: content-free verification facts cross the native boundary. */
import { PROVIDER_VERIFICATION_CODES, type ProviderVerificationCode } from "../../domain/index.js";
import type { ProviderAuthDriverObservation } from "../../ports/index.js";

// Exit codes 20–26 are mirrored by materialization.rs. No stdout/stderr is read.
export function providerVerificationExitCode(error: unknown): number {
  const failure = error as { code?: string; message?: string; name?: string; cause?: { code?: string } } | undefined;
  const code = failure?.code ?? failure?.message ?? "";
  if (["NVIDIA_API_KEY_INVALID", "OPENROUTER_API_KEY_INVALID"].includes(code)) return 20;
  if (code === "NVIDIA_AUTHENTICATION_REJECTED" || /^OPENROUTER_AUTHENTICATION_HTTP_(401|403)$/u.test(code)) return 21;
  if (code === "NVIDIA_RATE_LIMITED" || code === "OPENROUTER_AUTHENTICATION_HTTP_429") return 22;
  if (code === "NVIDIA_PROVIDER_TIMEOUT" || ["TimeoutError", "AbortError"].includes(failure?.name ?? "") ||
    /^OPENROUTER_AUTHENTICATION_HTTP_(408|504)$/u.test(code)) return 23;
  if (code === "NVIDIA_PROVIDER_UNREACHABLE" || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]
    .includes(failure?.cause?.code ?? "")) return 24;
  if (code === "NVIDIA_PROVIDER_REJECTED" || /^OPENROUTER_AUTHENTICATION_HTTP_[45][0-9]{2}$/u.test(code)) return 25;
  if (code === "NVIDIA_RESPONSE_INVALID") return 26;
  return 1;
}

/** Map only recognized native verification codes into account readiness; unknown failures remain unavailable. */
export function providerVerificationFailure(error: unknown, runtimeVersion: string): ProviderAuthDriverObservation {
  const supplied = (error as { code?: string } | undefined)?.code;
  const verificationCode: ProviderVerificationCode = supplied !== "PROVIDER_VERIFIED" &&
    PROVIDER_VERIFICATION_CODES.includes(supplied as ProviderVerificationCode)
    ? supplied as ProviderVerificationCode : "PROVIDER_VERIFICATION_UNAVAILABLE";
  const rejected = ["PROVIDER_AUTHENTICATION_REJECTED", "PROVIDER_API_KEY_INVALID"].includes(verificationCode);
  return { installationState: "installed", authenticationState: rejected ? "signedOut" : "unavailable",
    reason: rejected ? "loginRequired" : "backendUnavailable", runtimeVersion, verificationCode };
}
