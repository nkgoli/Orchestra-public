/** Classify session preparation failures into content-free stage and recovery reasons while retaining the original cause only for internal error chaining. */
/** Time consecutive startup steps without recording any session or provider identifiers. */
export function sessionPreparationTimer(now = () => performance.now()) {
  const counters = {};
  let previous = Math.floor(now());
  return {
    counters,
    mark(key) {
      const current = Math.max(previous, Math.floor(now()));
      counters[key] = current - previous;
      previous = current;
    },
  };
}

/** NFR-SUP-001: content-free preparation coordinates; never serialize the cause. */
export class SessionPreparationFailure extends Error {
  /** Map the preparation stage and recognized failure signature to the closed diagnostic reason vocabulary. */
  constructor(cause, stage, recovery) {
    super("ACP session preparation failed", { cause });
    const reason =
      ["MODEL_IDENTITY_MISMATCH", "EFFORT_CONTROL_UNAVAILABLE", "SPEED_CONTROL_UNAVAILABLE"].includes(cause?.preparationReasonCode)
        ? cause.preparationReasonCode
        : isMissingCodexRollout(cause)
          ? "MISSING_ROLLOUT"
          : cause?.detailCode === "SESSION_RESUME_REQUIRED"
            ? "RESUME_REQUIRED"
            : "FAILED";
    const suffix =
      reason === "MISSING_ROLLOUT" &&
      [
        "INELIGIBLE",
        "ACTIVE_TURN",
        "RECORD_NOT_UNSUBMITTED",
        "RECORD_CHANGED",
        "RESET_MARKED",
      ].includes(recovery)
        ? `_${recovery}`
        : "";
    this.preparationReasonCode = `ACP_SESSION_${stage === "ensure" ? "ENSURE" : "PREFERENCES"}_${reason}${suffix}`;
  }
}

/** Capture the latest bounded recovery decision and wrap preparation failure without serializing provider error content. */
export async function withSessionPreparationDiagnostics(stage, operation) {
  let recovery;
  try {
    return await operation((decision) => {
      recovery = decision;
    });
  } catch (cause) {
    throw new SessionPreparationFailure(cause, stage, recovery);
  }
}

/** Same narrow signature used by the existing empty-session recovery gate. */
export function isMissingCodexRollout(error) {
  return (
    error?.detailCode === "SESSION_RESUME_REQUIRED" &&
    error?.cause?.code === -32603 &&
    [
      error.cause.message,
      error.cause.data?.message,
      error.cause.data?.details,
    ].some(
      (value) =>
        typeof value === "string" &&
        value.length <= 16_384 &&
        /no rollout found for thread\b/iu.test(value),
    )
  );
}

/** Admit only closed preparation categories at the private relay boundary. */
export function sessionPreparationReason(value) {
  return typeof value === "string" &&
    /^ACP_SESSION_(?:ENSURE|PREFERENCES)_(?:FAILED|RESUME_REQUIRED|MODEL_IDENTITY_MISMATCH|EFFORT_CONTROL_UNAVAILABLE|SPEED_CONTROL_UNAVAILABLE|MISSING_ROLLOUT(?:_(?:INELIGIBLE|ACTIVE_TURN|RECORD_NOT_UNSUBMITTED|RECORD_CHANGED|RESET_MARKED))?)$/u.test(value)
    ? value : undefined;
}
