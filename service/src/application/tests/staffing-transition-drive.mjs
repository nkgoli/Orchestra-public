// Shared driver for the P3-39 A4.4 crash matrix.
//
// The worker and the battery must issue byte-identical command sequences with identical
// idempotency keys — that is what makes the recovery leg a genuine retry rather than a
// differently-shaped second run. Keeping the driver in one module is what guarantees it.
import { PATHS } from "./staffing-transition-paths.mjs";

/** Execute one declared transition path with stable idempotency keys. */
export async function drivePath(name, service, authority, onStep) {
  const steps = PATHS[name];
  if (steps === undefined) throw new Error(`unknown path ${name}`);
  const outcomes = [];
  for (const step of steps) {
    onStep?.(step.key);
    const envelope = {
      idempotencyKey: step.key,
      idempotencyFingerprint: step.key,
      transitionId: "stf_1",
    };
    let outcome;
    if (step.kind === "propose") {
      outcome = await service.propose({ ...envelope, proposal: step.proposal }, authority);
    } else if (step.kind === "cutover") {
      outcome = await service.commitCutover(envelope, authority);
    } else {
      outcome = await service.apply({ ...envelope, command: step.command }, authority);
    }
    outcomes.push({ key: step.key, outcome });
    // A refusal is a real outcome; stop so a later step cannot mask it.
    if (!outcome.ok) break;
  }
  return outcomes;
}
