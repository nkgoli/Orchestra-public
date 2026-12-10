/** Translate server attention eligibility into native notification requests; neither message prose nor a client clock creates attention. */
import type { AttentionCategory,AttentionSeverity } from '@orchestra/schemas/wire';
export type { AttentionCategory,AttentionSeverity } from '@orchestra/schemas/wire';

import type { NotificationPort } from "../shell/ports.js";
import { parseRoute } from "@orchestra/schemas/wire/routes";

export const ATTENTION_CATEGORIES = [
  "approval",
  "approvalExpiring",
  "budgetHardStop",
  "emergencyStop",
  "runFailed",
  "runDegraded",
  "runRecovered",
  "policyDenied",
  "finalError",
] as const;

/**
 * A server-owned attention fact. No prose, log, provider delta, or client clock is part
 * of this shape, so those inputs cannot create or resolve attention (ADR-026 §1).
 */
export interface AttentionProjection {
  readonly attentionId: string;
  readonly generation: number;
  readonly subject: string;
  readonly category: AttentionCategory;
  readonly severity: AttentionSeverity;
  readonly route: string;
  readonly status: "active" | "resolved" | "superseded" | "expired" | "revoked";
  /**
   * Evaluated by the server at this projection boundary. The client never compares an
   * expiry timestamp to its own clock.
   */
  readonly deliveryEligible: boolean;
}

export type AttentionDeliveryResult =
  | { readonly status: "presented" | "deduplicated" | "permissionDenied" }
  | { readonly status: "notCurrent" | "invalidProjection" | "focused" };

/**
 * Bridges a committed attention projection to the native shell. Notification strings are
 * deliberately absent: the native boundary constructs the generic privacy-safe text.
 */
export async function deliverAttention(
  projection: AttentionProjection,
  options: {
    readonly notifications: NotificationPort;
    readonly focusedRoute?: string;
  },
): Promise<AttentionDeliveryResult> {
  if (!isValidProjection(projection)) {
    return { status: "invalidProjection" };
  }
  if (projection.status !== "active" || !projection.deliveryEligible) {
    return { status: "notCurrent" };
  }
  if (options.focusedRoute === projection.route) {
    return { status: "focused" };
  }
  return await options.notifications.presentAttention({
    attentionId: projection.attentionId,
    generation: projection.generation,
    deliveryClass: "desktop",
    subject: projection.subject,
    category: projection.category,
    severity: projection.severity,
    route: projection.route,
  });
}

/** Check the notification coordinate, generation, category and route before invoking the native shell. */
export function isValidProjection(
  projection: AttentionProjection,
): boolean {
  return (
    isOpaqueId(projection.attentionId) &&
    isOpaqueId(projection.subject) &&
    Number.isSafeInteger(projection.generation) &&
    projection.generation > 0 &&
    (ATTENTION_CATEGORIES as readonly string[]).includes(projection.category) &&
    ["info", "warning", "urgent"].includes(projection.severity) &&
    ["active", "resolved", "superseded", "expired", "revoked"].includes(
      projection.status,
    ) &&
    typeof projection.deliveryEligible === "boolean" &&
    parseRoute(projection.route).ok
  );
}

/** Restrict native attention identifiers to a bounded opaque alphabet. */
function isOpaqueId(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}
