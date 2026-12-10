/** Classify Manager failure reason codes. ADR-270: the native Manager reads failures through its MCP tools, so no prompt guidance is rendered here. */
import { MANAGER_DECISION_FEEDBACK_REASON_CODES } from "../../ports/index.js";

const MANAGER_CORRECTABLE_FAILURE_REASON_CODES: ReadonlySet<string> = new Set([
  ...MANAGER_DECISION_FEEDBACK_REASON_CODES,
  "PERSISTENT_BACKEND_PERMISSION_DENIED",
]);

/** Include permission denial in the set that can carry bounded Manager correction feedback. */
export function isManagerCorrectableFailureReasonCode(
  reasonCode: string,
): boolean {
  return MANAGER_CORRECTABLE_FAILURE_REASON_CODES.has(reasonCode);
}
