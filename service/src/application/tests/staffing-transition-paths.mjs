// The A4.4 command paths the P3-39 crash matrix drives (ADR-040 §2-§8).
//
// Between them these paths reach every state in TRANSITION_STATES, so "kill at every A4.4
// transition state" is enumerable rather than assumed. `terminal` is what the path must
// replay to once it has run to completion, which is what the recovery leg asserts.
//
// Shared by the worker (which is killed partway) and the battery (which recovers in-process).

const PROPOSAL = {
  transitionId: "stf_1",
  scopeId: "scope-1",
  requestedBy: "human:alex",
  sourceRoleVersion: "role@1",
  predecessorAttemptId: "att-pred",
  targetRoleVersion: "role@2",
  boundary: "checkpoint",
  idempotencyKey: "propose",
  expectedVersions: {},
};

const propose = { key: "propose", kind: "propose", proposal: PROPOSAL };
const evaluate = { key: "evaluate", kind: "apply", command: { kind: "evaluate" } };

const evaluated = (outcome, reason) => ({
  key: `evaluated-${outcome}`,
  kind: "apply",
  command: reason === undefined
    ? { kind: "evaluated", outcome }
    : { kind: "evaluated", outcome, reason },
});

const apply = (key, command) => ({ key, kind: "apply", command });

/** propose -> evaluating -> scheduled -> quiescing -> applying */
const toApplying = [
  propose,
  evaluate,
  evaluated("eligible"),
  apply("boundary", { kind: "boundaryReached" }),
  apply("quiesced", { kind: "quiesced" }),
];

export const PATHS = {
  // proposed, evaluating, scheduled, quiescing, applying, verifying, active
  happy: [
    ...toApplying,
    { key: "cutover", kind: "cutover" },
    apply("verified", { kind: "verified" }),
  ],

  // acceptanceRequired, approvalRequired reached on the way to active
  acceptance: [
    propose,
    evaluate,
    evaluated("needsAcceptance"),
    apply("accept", { kind: "accept" }),
    apply("approve", { kind: "approve" }),
    apply("boundary", { kind: "boundaryReached" }),
    apply("quiesced", { kind: "quiesced" }),
    { key: "cutover", kind: "cutover" },
    apply("verified", { kind: "verified" }),
  ],

  // rejected, via a declined acceptance
  decline: [
    propose,
    evaluate,
    evaluated("needsAcceptance"),
    apply("decline", { kind: "decline", reason: "not available" }),
  ],

  // rejected, via a denied approval
  deny: [
    propose,
    evaluate,
    evaluated("needsApproval"),
    apply("deny", { kind: "deny", reason: "policy" }),
  ],

  // rejected, straight from evaluation
  ineligible: [propose, evaluate, evaluated("ineligible", "separation of duties")],

  // cancelled, before cutover
  cancel: [propose, evaluate, apply("cancel", { kind: "cancel" })],

  // pausedForDecision, via quiesce timeout (§3: a timeout pauses, never partially applies)
  quiesceTimeout: [
    propose,
    evaluate,
    evaluated("eligible"),
    apply("boundary", { kind: "boundaryReached" }),
    apply("quiesceTimeout", { kind: "quiesceTimeout" }),
  ],

  // pausedForDecision, via ADR-041 §6 re-evaluation refusing at APPLYING
  cutoverRefused: [
    ...toApplying,
    apply("cutoverRefused", { kind: "cutoverRefused", reason: "material change" }),
  ],

  // rolledBack, after a failed verification with a still-valid plan (§6)
  rollback: [
    ...toApplying,
    { key: "cutover", kind: "cutover" },
    apply("verificationFailed", { kind: "verificationFailed", reason: "smoke failed" }),
  ],
};

/** The state each path replays to once complete. */
export const TERMINAL_STATE = {
  happy: "active",
  acceptance: "active",
  decline: "rejected",
  deny: "rejected",
  ineligible: "rejected",
  cancel: "cancelled",
  quiesceTimeout: "pausedForDecision",
  cutoverRefused: "pausedForDecision",
  rollback: "rolledBack",
};

/** Paths whose completion commits a cutover, and so must end with exactly one successor. */
export const COMMITS_CUTOVER = new Set(["happy", "acceptance", "rollback"]);

/**
 * The successor attempt id a cutover path must produce.
 *
 * Derived, not hardcoded: `deriveSuccessorAttemptId` binds the transition id to the version
 * the cutover commits at, and each preceding step advances the version by one — so the
 * cutover sees version `index - 1`. Computing it here means a path gaining a step cannot
 * silently pass against a stale literal.
 */
export function successorIdFor(pathName) {
  const index = PATHS[pathName].findIndex((step) => step.kind === "cutover");
  if (index < 0) throw new Error(`${pathName} has no cutover step`);
  return `stf_1:successor:${index - 1}`;
}

/** Every state the matrix claims to cover, asserted against TRANSITION_STATES. */
export const COVERED_STATES = [
  "proposed",
  "evaluating",
  "acceptanceRequired",
  "approvalRequired",
  "scheduled",
  "quiescing",
  "applying",
  "verifying",
  "active",
  "rejected",
  "cancelled",
  "rolledBack",
  "pausedForDecision",
];
