/** Deterministic scripted provisioning port; product authorization belongs to the real service. */
export class FakeManagerContextBridge {
  supportsCommands = false;
  observations = [];
  next = 0;
  activationFailure;

  /** Record the binding and return deterministic fake subject/token coordinates. */
  provision(binding) {
    const number = ++this.next;
    const session = { subjectId: `manager-context:fake-${number}`, bearerToken: `fake-token-${number}` };
    this.observations.push({ operation: "provision", binding: structuredClone(binding), ...session });
    return session;
  }

  /** Record the turn binding and optionally throw the configured activation failure. */
  async activate(subjectId, turn) {
    this.observations.push({ operation: "activate", subjectId, turn: structuredClone(turn) });
    if (this.activationFailure !== undefined) throw new Error(this.activationFailure);
  }

  /** Record deactivation coordinates without changing a real bridge session. */
  deactivate(subjectId, attemptId) { this.observations.push({ operation: "deactivate", subjectId, attemptId }); }

  /** Record subject revocation without credential or runtime effects. */
  revoke(subjectId) { this.observations.push({ operation: "revoke", subjectId }); }
}
