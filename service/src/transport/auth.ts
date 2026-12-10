/** HTTP authentication contracts and Mode A local-session verifier (ADR-006). Route-specific grants are checked after a principal is authenticated. */
import { createHash, timingSafeEqual } from "node:crypto";

export interface AuthenticationRequest {
  readonly route?: string;
  readonly localSessionHeader?: string;
  readonly authorizationHeader?: string;
}

export interface AuthenticatedSubject {
  readonly tenantId: string;
  readonly subjectId: string;
  readonly method: "localSession" | "oidc" | "agentAttempt" | "agentRead";
}

export type AuthenticationResult =
  | {
      readonly status: "authenticated";
      readonly subject: AuthenticatedSubject;
    }
  | { readonly status: "denied" };

export interface RequestAuthenticator {
  authenticate(
    request: AuthenticationRequest,
  ): Promise<AuthenticationResult>;
}

export interface LocalSessionAuthenticatorOptions {
  readonly sessionToken: string;
  readonly tenantId: string;
  readonly subjectId: string;
}

/**
 * Mode A authentication from ADR-006. The rendezvous-file owner supplies the
 * high-entropy token; the HTTP layer never reads the file or mints credentials.
 */
export function createLocalSessionAuthenticator(
  options: LocalSessionAuthenticatorOptions,
): RequestAuthenticator {
  if (Buffer.byteLength(options.sessionToken, "utf8") < 32) {
    throw new Error("local session token must contain at least 32 UTF-8 bytes");
  }
  if (options.tenantId.length === 0 || options.subjectId.length === 0) {
    throw new Error("local session principal must include tenant and subject IDs");
  }
  const expectedDigest = digest(options.sessionToken);

  return {
    /** Hash before timing-safe comparison so candidate token length does not alter the comparison shape. */
    async authenticate(request): Promise<AuthenticationResult> {
      const candidate = request.localSessionHeader;
      if (candidate === undefined) {
        return { status: "denied" };
      }
      const candidateDigest = digest(candidate);
      if (!timingSafeEqual(expectedDigest, candidateDigest)) {
        return { status: "denied" };
      }
      return {
        status: "authenticated",
        subject: {
          tenantId: options.tenantId,
          subjectId: options.subjectId,
          method: "localSession",
        },
      };
    },
  };
}

/** Produce fixed-length token digests for timing-safe equality; never retain the presented token. */
function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
