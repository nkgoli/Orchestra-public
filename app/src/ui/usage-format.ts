/** ADR-347/ADR-352: how the usage views write the service's numbers. Formatting only; every figure comes from a projection. */

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 3 });

/** A token or request count in a few characters (8.06M); the full figure belongs beside it for assistive technology. */
export function formatCompact(value: number): string {
  return Math.abs(value) < 1_000 ? value.toLocaleString() : compact.format(value);
}

/** A decimal USD string as money; absence stays visible as "Unknown", never $0. */
export function formatCost(value: string | null): string {
  if (value === null) return "Unknown";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "Unknown";
  return `$${amount.toFixed(amount < 0.01 && amount > 0 ? 6 : 2)}`;
}

/** A service-authored ratio as a whole percentage; a sliver reads as "<1%". */
export function formatShare(ratio: number): string {
  if (ratio > 0 && ratio < 0.005) return "<1%";
  return `${Math.round(ratio * 100)}%`;
}

/** A service-authored change ratio with its direction. */
export function formatChange(ratio: number): string {
  const percent = Math.round(ratio * 100);
  if (percent === 0) return "No change";
  return `${percent > 0 ? "+" : "−"}${Math.abs(percent).toLocaleString()}%`;
}
