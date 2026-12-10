/** Send explicit Plan Version decisions to the authenticated service with version, content/action hashes and caller-owned idempotency identity. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import type { PlanReviewProjection } from "../core/plan-review.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** HTTP adapter for plan acceptance and revision requests; it does not locally advance plan state. */
export class PlanReviewClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Build acceptance hash fences or a change-request reason for the exact projected Plan Version. */
  decide(
    action: "accept" | "requestChanges",
    projectId: string,
    review: PlanReviewProjection,
    reason: string,
    idempotencyKey: string,
  ): Promise<void> {
    return this.#send(
      projectId,
      review,
      action === "accept" ? "accept" : "request-changes",
      action === "accept"
        ? {
            expectedVersion: review.aggregateVersion,
            contentHash: review.contentHash,
            actionHash: review.actionHash,
            idempotencyKey,
          }
        : { expectedVersion: review.aggregateVersion, reason, idempotencyKey },
    );
  }

  /** Post to the version-specific route without cookies or redirects and require an affirmative accepted response. */
  async #send(
    projectId: string,
    review: PlanReviewProjection,
    action: "accept" | "request-changes",
    body: Record<string, unknown>,
  ): Promise<void> {

    /** Encode project and artifact identifiers as individual route segments. */
    const segment = (value: string) => encodeURIComponent(value);
    const response = await this.#fetch(new URL(
      `/projects/${segment(projectId)}/plans/${segment(review.planId)}` +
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
    if (!response.ok) throw serviceRequestFailure(response, "COCKPIT_PLAN_REVIEW_REFUSED");
    const value = await response.json() as { readonly accepted?: unknown };
    if (value.accepted !== true) throw new Error("COCKPIT_PLAN_REVIEW_INVALID_RESPONSE");
  }
}
