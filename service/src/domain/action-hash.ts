// P1-24 — the normalized action hash (ADR-013 §1/§7.10, baseline 1246). An approval binds
// the EXACT action being authorized: a decision must present a matching hash or it is refused
// ("you cannot approve a mutated action"). This pure module constructs the domain-separated
// RFC 8785 (JCS) preimage; infrastructure applies SHA-256 so runtime crypto stays outside
// the domain dependency graph.
//
// JCS subset: objects with keys sorted by UTF-16 code unit, arrays in order, JSON string
// escaping, booleans/null literal, and INTEGER numbers only. Non-integer numbers are rejected
// on purpose — money and quantities cross this boundary as decimal STRINGS (baseline 14.1),
// never as floats, so there is no float-formatting ambiguity to canonicalize.

// Domain-separation prefix so an action-hash preimage can never collide with any other
// SHA-256 use in the platform (evidence hashes, content hashes, …).
const DOMAIN_PREFIX = "orchestra.action-hash.v1\n";

export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue };

/**
 * P10DESIGN-08: where a value holds its first number that is not a whole number, which canonicalize refuses, as a path such as
 * design.screens[0].content[2].props.value; undefined when it holds none. Callers refuse such input as their own typed rejection
 * before hashing, so a fraction an agent or person sent never reads as a failure of unknown outcome.
 */
export function nonIntegerPath(value: unknown, path = ""): string | undefined {
  if (typeof value === "number") return Number.isInteger(value) ? undefined : path;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = nonIntegerPath(item, `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  for (const [key, item] of Object.entries(value)) {
    const found = nonIntegerPath(item, path === "" ? key : `${path}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** RFC 8785 (JCS) canonical serialization of the supported value subset. */
export function canonicalize(value: CanonicalValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new RangeError("action-hash inputs must not contain non-integer numbers — use decimal strings");
    }
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  // Plain object: sort keys by UTF-16 code unit (default string sort), skip undefined.
  const record = value as { readonly [key: string]: CanonicalValue };
  const keys = Object.keys(record).sort();
  const members = keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key] as CanonicalValue)}`);
  return `{${members.join(",")}}`;
}

/** The normalized-action shape the hash binds (ADR-013 §1). Optional fields are omitted, not null. */
export interface NormalizedAction {
  readonly action: string;
  readonly actor: string;
  readonly target: string;
  readonly resourceVersion: number;
  readonly credentialRef?: string;
  readonly credentialVersion?: number;
  readonly policyDecisionRef?: string;
  readonly dataDestinations?: readonly string[];
  readonly budgetReservationRef?: string;
  readonly expiresAt?: string;
  readonly fence?: number;
  /** Extra normalized fields (paths, recipients, payload hash, base SHA, environment, …). */
  readonly extra?: { readonly [key: string]: CanonicalValue };
}

/** Assemble the hash input with absent options omitted, copied destination arrays and authored extra fields. */
function toCanonicalObject(action: NormalizedAction): { readonly [key: string]: CanonicalValue } {
  const base: { [key: string]: CanonicalValue } = {
    action: action.action,
    actor: action.actor,
    target: action.target,
    resourceVersion: action.resourceVersion,
  };
  if (action.credentialRef !== undefined) base["credentialRef"] = action.credentialRef;
  if (action.credentialVersion !== undefined) base["credentialVersion"] = action.credentialVersion;
  if (action.policyDecisionRef !== undefined) base["policyDecisionRef"] = action.policyDecisionRef;
  if (action.dataDestinations !== undefined) base["dataDestinations"] = [...action.dataDestinations];
  if (action.budgetReservationRef !== undefined) base["budgetReservationRef"] = action.budgetReservationRef;
  if (action.expiresAt !== undefined) base["expiresAt"] = action.expiresAt;
  if (action.fence !== undefined) base["fence"] = action.fence;
  if (action.extra !== undefined) {
    for (const [key, value] of Object.entries(action.extra)) base[key] = value;
  }
  return base;
}

/** Construct the domain-separated UTF-8 preimage for the infrastructure SHA-256 adapter. */
export function actionHashPreimage(action: NormalizedAction): string {
  const canonical = canonicalize(toCanonicalObject(action));
  return `${DOMAIN_PREFIX}${canonical}`;
}
