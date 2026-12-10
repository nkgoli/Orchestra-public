/** Checks bounded diagnostic coordinates and distinguishes connection failures from permanent request or projection errors. */

import { it, expect } from "vitest";
import {
  diagnosticContext,
  serviceRequestFailure,
  isServiceConnectionFailure,
  isRetryableServiceReadFailure,
} from "../service-request-error.js";
import { assertUICase } from "../../tests/scenario-case.js";

it("UI-157/NFR-MNT-001: service-request-error scenario", async () => {
  {
    await assertUICase("P10LIVEUPDATES-01/NFR-REL-003: read retries retain bounded numeric Retry-After without retrying authority or protocol refusals", () => {
      for (const status of [429, 500]) {
        const error = serviceRequestFailure({ status, headers: new Headers({ "retry-after": "3" }) }, "COCKPIT_FEED_UNAVAILABLE");
        expect(isRetryableServiceReadFailure(error)).toBe(true);
        expect(error.retryAfterMs).toBe(3_000);
        expect(diagnosticContext(error)).toEqual({ reasonCode: "COCKPIT_FEED_UNAVAILABLE" });
      }
      for (const status of [400, 401, 403, 404, 409, 501, 502, 503, 504]) {
        expect(isRetryableServiceReadFailure(serviceRequestFailure({ status, headers: new Headers() }, "COCKPIT_FEED_UNAVAILABLE"))).toBe(false);
      }
      for (const value of ["-1", "1.5", "invalid", "9999999"]) {
        expect(serviceRequestFailure({ headers: new Headers({ "retry-after": value }) }, "COCKPIT_FEED_UNAVAILABLE").retryAfterMs).toBeUndefined();
      }
    }, { before: [], after: [] });
    await assertUICase("preserves only authenticated request and correlation headers", () => {
        const error = serviceRequestFailure(
          {
            headers: new Headers({
              "x-request-id": "request-123",
              "x-correlation-id": "correlation-456",
              "x-secret": "must-not-appear",
            }),
          },
          "COCKPIT_PROJECTION_UNAVAILABLE",
        );

        expect(diagnosticContext(error)).toEqual({
          reasonCode: "COCKPIT_PROJECTION_UNAVAILABLE",
          requestId: "request-123",
          correlationId: "correlation-456",
        });
        expect(JSON.stringify(diagnosticContext(error))).not.toContain(
          "must-not-appear",
        );
      }, { before: [], after: [] });

    await assertUICase("drops malformed header and exception content", () => {
        const error = serviceRequestFailure(
          {
            headers: new Headers({
              "x-request-id": "https://example.test/?token=secret",
              "x-correlation-id": "contains spaces and secret",
            }),
          },
          "not a stable code: secret",
        );

        expect(diagnosticContext(error)).toEqual({});
      }, { before: [], after: [] });

    await assertUICase("NFR-REL-003: distinguishes unavailable sessions from permanent request or projection failures", () => {
      for (const status of [401, 502, 503, 504]) {
        const error = serviceRequestFailure({ headers: new Headers(), status }, "PROJECT_REGISTRY_REQUEST_FAILED");
        expect(isServiceConnectionFailure(error)).toBe(true);
        expect(diagnosticContext(error)).toEqual({ reasonCode: "PROJECT_REGISTRY_REQUEST_FAILED" });
      }
      for (const status of [400, 403, 404, 409, 500]) {
        expect(isServiceConnectionFailure(serviceRequestFailure({ headers: new Headers(), status }, "COCKPIT_PROJECTION_UNAVAILABLE"))).toBe(false);
      }
      for (const reason of ["PROJECT_REGISTRY_TRANSPORT_FAILED", "COCKPIT_TRANSPORT_FAILED"]) expect(isServiceConnectionFailure(new Error(reason))).toBe(true);
      for (const reason of ["COCKPIT_PROJECTION_INVALID", "PROJECT_REGISTRY_RESPONSE_TOO_LARGE"]) expect(isServiceConnectionFailure(new Error(reason))).toBe(false);
      expect(isServiceConnectionFailure(new TypeError("application bug"))).toBe(false);
    }, { before: [], after: [] });
  }
}, 120_000);
