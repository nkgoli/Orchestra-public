/** Lifecycle helper fixtures model exact one-time confirmation and staged upgrade selection. */

/** Track authorized and consumed confirmation/operation/generation tuples. */
export class FakeLifecycleConfirmation {

  /** Start with no authorized or consumed confirmations. */
  constructor() {
    this.authorized = new Set();
    this.consumed = new Set();
  }

  /** Report replay for consumed tuples, deny unregistered tuples, and consume an authorized tuple once. */
  async consume(request) {
    const binding = `${request.confirmationId}:${request.operation}:${request.operationId}:${request.expectedGeneration}`;
    if (this.consumed.has(binding)) return "alreadyConsumed";
    if (!this.authorized.has(binding)) return "denied";
    this.consumed.add(binding);
    return "authorized";
  }

  /** Authorize the complete supplied confirmation and operation identity. */
  authorizeExact(request) {
    this.authorized.add(
      `${request.confirmationId}:${request.operation}:${request.operationId}:${request.expectedGeneration}`,
    );
  }
}

/** Hold detached staged targets keyed by operation and predecessor generation. */
export class FakeStagedUpgradeCatalog {

  /** Index the supplied targets without verifying or staging release files. */
  constructor(targets = []) {
    this.targets = new Map(
      targets.map((target) => [
        `${target.operationId}:${target.oldGeneration}`,
        structuredClone(target),
      ]),
    );
  }

  /** Return the target for an exact operation/expected-generation pair, or undefined. */
  async resolve(request) {
    const value = this.targets.get(
      `${request.operationId}:${request.expectedGeneration}`,
    );
    return value === undefined ? undefined : structuredClone(value);
  }
}
