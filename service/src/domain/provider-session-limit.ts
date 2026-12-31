/** Extract explicit subscription reset times from provider terminal errors. No model text or provider message is retained. */

import { projectAgentBillingIdentity, type ProjectAgentBinding } from "./project-registry.js";

/** Stable account scope shared by the live queue and retained failures. Model and
 * executable updates do not change the account. Never log this private key. */
export function providerSessionAccount(runtimeKind: string,
  selection: Pick<ProjectAgentBinding, "providerProfileId" | "executionBackendId" | "billing">): string {
  return JSON.stringify([runtimeKind, selection.providerProfileId, selection.executionBackendId ?? "acp-runtime",
    projectAgentBillingIdentity(selection.billing)]);
}

const MINUTE = 60_000;
// Bound an undated clock to Claude's five-hour session. An expired clock must not hold work until tomorrow.
const SESSION_MINUTES = 5 * 60;
// A provider's weekly reset can span a daylight-saving change. Reject dates beyond the supported window.
export const MAX_PROVIDER_RESET_MS = (7 * 24 + 1) * 60 * MINUTE;

/**
 * Return a reset instant in epoch milliseconds, or undefined for unrecognized or ambiguous refusals.
 * Pass only the failed turn's runtime error and the timestamp when it occurred, including on replay.
 * A warning, generic 429, usage estimate or missing provider time zone cannot schedule a wait.
 */
export function providerSessionResetAt(message: string, nowMs: number): number | undefined {
  if (typeof message !== "string" || message.length > 4_000 || !Number.isSafeInteger(nowMs)) return undefined;
  const reason = message.trim()
    .replace(/^(?:runtime error:\s*)?(?:internal error:\s*)?/iu, "")
    .replace(/^turn failed \(terminal 'failed', kind 'modelError'\):\s*/iu, "")
    .replace(/^api error 429(?: \[request_id=[\w-]{1,128}\])?:\s*/iu, "");

  const session = /^you['’]ve hit your session limit\s*·\s*resets(?: at)?\s+(0?[1-9]|1[0-2])(?::([0-5]\d))?\s*([ap]m)\s*\((UTC|GMT|[a-z]+(?:\/[\w+-]{1,32}){1,3})\)\.?$/iu.exec(reason);
  if (session) {
    const hour = Number(session[1]) % 12 + (session[3]!.toLowerCase() === "pm" ? 12 : 0);
    const clock = String(hour).padStart(2, "0") + ":" + (session[2] ?? "00");
    return nextSessionClock(clock, session[4]!, nowMs);
  }

  const weekly = /^you['\u2019]ve hit your weekly limit\s*\u00b7\s*resets(?: at)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+([1-9]|[12]\d|3[01]),\s*(\d{4}),\s*(0?[1-9]|1[0-2])(?::([0-5]\d))?\s*([ap]m)\s*\((UTC|GMT|[a-z]+(?:\/[\w+-]{1,32}){1,3})\)\.?$/iu.exec(reason);
  if (weekly) {
    const month = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(weekly[1]!.toLowerCase());
    const hour = Number(weekly[4]) % 12 + (weekly[6]!.toLowerCase() === "pm" ? 12 : 0);
    const wall = Date.UTC(Number(weekly[3]), month, Number(weekly[2]), hour, Number(weekly[5] ?? 0));
    if (new Date(wall).getUTCMonth() !== month || Math.abs(wall - nowMs) > MAX_PROVIDER_RESET_MS + 24 * 60 * MINUTE) return undefined;
    return weeklyReset(wall, weekly[7]!, nowMs);
  }

  const quota = /^subscription quota exhausted\.\s*your usage window resets at\s+([0-9T:.+-]{18,34}[\dZ])\.?(?:\s*\(rate_limit_error\)\.?)?(?:\s*the host marks this non-retryable\.?)?$/iu.exec(reason);
  if (!quota) return undefined;
  const reset = quota[1]!;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/u.test(reset)) return undefined;
  const at = Date.parse(reset);
  if (!Number.isFinite(at) || at <= nowMs || at - nowMs > MAX_PROVIDER_RESET_MS) return undefined;
  // Date.parse can silently roll a nonexistent calendar date into the following month.
  const day = reset.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? at : undefined;
}

/** Walk actual minutes in the provider's zone. This covers local midnight, fractional offsets and
 * skipped or repeated daylight-saving hours without guessing the device's current UTC offset. */
function nextSessionClock(clock: string, timeZone: string, nowMs: number): number | undefined {
  try {
    const local = new Intl.DateTimeFormat("en-GB", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", timeZone });
    const current = Math.floor(nowMs / MINUTE);
    for (let i = 1; i <= SESSION_MINUTES; i++) {
      const candidate = (current + i) * MINUTE;
      if (local.format(candidate) === clock) return candidate;
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // Unrecognized zone or out-of-range instant. Never fall back to the local machine's time zone.
  }
  return undefined;
}

/** Resolve the provider's dated wall clock using the offsets on either side of
 * a possible daylight-saving transition. Reject gaps and repeated local times. */
function weeklyReset(wall: number, timeZone: string, nowMs: number): number | undefined {
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit" });
    const local = (ms: number) => {
      const parts = Object.fromEntries(fmt.formatToParts(ms).map(p => [p.type, Number(p.value)]));
      return Date.UTC(parts["year"]!, parts["month"]! - 1, parts["day"]!, parts["hour"]!, parts["minute"]!);
    };
    const matches = new Set<number>();
    for (const hours of [-24, 0, 24]) {
      const sample = wall + hours * 60 * MINUTE;
      const candidate = wall + (sample - local(sample));
      if (local(candidate) === wall) matches.add(candidate);
    }
    const [only] = matches;
    if (matches.size === 1 && only !== undefined && only > nowMs && only - nowMs <= MAX_PROVIDER_RESET_MS) return only;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return undefined;
}
