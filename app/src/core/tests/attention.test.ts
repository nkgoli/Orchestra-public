/** Checks native attention delivery uses current service facts and typed coordinates, without carrying notification text. */

import { it, expect, vi } from "vitest";
import {
  type AttentionProjection,
  deliverAttention,
  isValidProjection,
} from "../attention.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

/** Builds an eligible approval-attention projection for lifecycle and route-boundary mutations. */
function attention(
  overrides: Partial<AttentionProjection> = {},
): AttentionProjection {
  return {
    attentionId: "attn_01",
    generation: 4,
    subject: "subject_01",
    category: "approval",
    severity: "warning",
    route: "/project/project_01/item/item_01",
    status: "active",
    deliveryEligible: true,
    ...overrides,
  };
}

it("UI-157/NFR-MNT-001: attention scenario", async () => {
  {
    await assertUICase("passes only typed projection coordinates to the native privacy boundary", async () => {
        const presentAttention = vi.fn().mockResolvedValue({ status: "presented" });
        const result = await deliverAttention(attention(), {
          notifications: { presentAttention },
        });

        expect(result).toEqual({ status: "presented" });
        expect(presentAttention).toHaveBeenCalledWith({
          attentionId: "attn_01",
          generation: 4,
          deliveryClass: "desktop",
          subject: "subject_01",
          category: "approval",
          severity: "warning",
          route: "/project/project_01/item/item_01",
        });
        expect(JSON.stringify(presentAttention.mock.calls)).not.toContain("title");
        expect(JSON.stringify(presentAttention.mock.calls)).not.toContain("body");
      }, { before: [], after: [] });

    await assertUICases(["resolved", "superseded", "expired", "revoked"] as const, "never presents a %s attention record", async (status) => {
          const presentAttention = vi.fn();
          expect(
            await deliverAttention(attention({ status }), {
              notifications: { presentAttention },
            }),
          ).toEqual({ status: "notCurrent" });
          expect(presentAttention).not.toHaveBeenCalled();
        }, { before: [], after: [] });

    await assertUICase("uses the server eligibility fact instead of a client clock", async () => {
        const presentAttention = vi.fn();
        expect(
          await deliverAttention(attention({ deliveryEligible: false }), {
            notifications: { presentAttention },
          }),
        ).toEqual({ status: "notCurrent" });
        expect(presentAttention).not.toHaveBeenCalled();
        expect(deliverAttention).toHaveLength(2);
      }, { before: [], after: [] });

    await assertUICase("suppresses a redundant focused-route toast without resolving attention", async () => {
        const projection = attention();
        const presentAttention = vi.fn();
        expect(
          await deliverAttention(projection, {
            notifications: { presentAttention },
            focusedRoute: projection.route,
          }),
        ).toEqual({ status: "focused" });
        expect(presentAttention).not.toHaveBeenCalled();
      }, { before: [], after: [] });

    await assertUICase("fails closed on malformed opaque coordinates and hostile routes", async () => {
        const presentAttention = vi.fn();
        for (const projection of [
          attention({ attentionId: "../../secret" }),
          attention({ subject: "" }),
          attention({ generation: 0 }),
          attention({ route: "/project/p/item/i?token=secret" }),
        ]) {
          expect(isValidProjection(projection)).toBe(false);
          expect(
            await deliverAttention(projection, {
              notifications: { presentAttention },
            }),
          ).toEqual({ status: "invalidProjection" });
        }
        expect(presentAttention).not.toHaveBeenCalled();
      }, { before: [], after: [] });
  }
}, 120_000);
