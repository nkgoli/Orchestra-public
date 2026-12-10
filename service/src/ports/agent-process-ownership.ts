/** FR-RUNTIME-008/NFR-REL-001: a PID alone never authorizes workspace recovery. */
export interface AgentProcessOwnershipPort {
  /** Resolves only after every recorded native execution for this attempt has stopped. */
  quiesce(attemptId: string): Promise<void>;
  /** Reconcile a caller-proved prehost refusal; any recorded processes still require native stopped proof. */
  reconcileUnstarted?(attemptId: string): Promise<void>;
  /** Reconcile exact operator-audited reserved custody; an absent private directory is checked twice and any present process needs native stop proof. */
  reconcileOperatorCustody?(attemptId: string): Promise<void>;
  /** ADR-388: count the attempt's sent tool calls whose result was never observed, with a content-free warning; never a refusal. */
  unknownOperationOutcomes?(attemptId: string): Promise<number>;
}
