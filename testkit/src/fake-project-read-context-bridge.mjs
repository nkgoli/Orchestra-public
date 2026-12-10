/** Scripted consultation capability provisioning; no product authorization logic. */
export class FakeProjectReadContextBridge {
  observations = [];
  next = 0;
  /** Record the binding and return deterministic fake read-context credentials. */
  provision(binding) {
    const number = ++this.next;
    const session = { subjectId: `project-read:fake-${number}`, bearerToken: `fake-read-token-${number}` };
    this.observations.push({ operation: "provision", binding: structuredClone(binding), ...session });
    return session;
  }
  /** Record revocation without touching real bridge state. */
  revoke(subjectId) { this.observations.push({ operation: "revoke", subjectId }); }
}
