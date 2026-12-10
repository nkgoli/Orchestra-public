/** Send exact Requirement Set Version decisions, carrying service-projected comparison hashes and caller-owned retry identity. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { RequirementReviewProjection } from "../core/requirement-review.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for human requirement acceptance and revision requests; durable outcome remains service-owned. */
export class RequirementReviewClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Bind acceptance to the displayed semantic diff, impact and action hashes as well as the aggregate version. */
  accept(projectId: string, review: RequirementReviewProjection, idempotencyKey: string) {
    return this.#send(projectId, review, "accept", {
      expectedVersion: review.aggregateVersion,
      semanticDiffHash: review.semanticDiffHash,
      impactHash: review.impactHash,
      actionHash: review.actionHash,
      idempotencyKey,
    });
  }

  /** Submit a revision reason for the exact displayed version under the supplied idempotency key. */
  requestChanges(
    projectId: string,
    review: RequirementReviewProjection,
    reason: string,
    idempotencyKey: string,
  ) {
    return this.#send(projectId, review, "request-changes", {
      expectedVersion: review.aggregateVersion,
      reason,
      idempotencyKey,
    });
  }

  /** Dispatch the selected human action without allocating a new retry identity. */
  decide(
    action: "accept" | "requestChanges",
    projectId: string,
    review: RequirementReviewProjection,
    reason: string,
    idempotencyKey: string,
  ): Promise<void> {
    return action === "accept"
      ? this.accept(projectId, review, idempotencyKey)
      : this.requestChanges(projectId, review, reason, idempotencyKey);
  }

  /** Post to the exact version route without cookies or redirects and reject a missing affirmative acceptance response. */
  async #send(
    projectId: string,
    review: RequirementReviewProjection,
    action: "accept" | "request-changes",
    body: Record<string, unknown>,
  ): Promise<void> {

    /** Encode project and Requirement Set identifiers before composing their route. */
    const segment = (value: string) => encodeURIComponent(value);
    const response = await this.#fetch(new URL(
      `/projects/${segment(projectId)}/requirement-sets/${segment(review.requirementSetId)}` +
        `/versions/${segment(review.version.id)}/${action}`,
      this.#base,
    ), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-Orchestra-Session": this.#session,
      },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) throw serviceRequestFailure(response, "COCKPIT_REQUIREMENT_REVIEW_REFUSED");
    const value = await response.json() as { readonly accepted?: unknown };
    if (value.accepted !== true) throw new Error("COCKPIT_REQUIREMENT_REVIEW_INVALID_RESPONSE");
  }
}
