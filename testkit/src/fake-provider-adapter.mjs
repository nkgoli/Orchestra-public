/** Deterministic fake for the secret-free provider-adapter launcher port. */
export class FakeProviderAdapterLauncher {
  /** Configure verification/launch errors and initialize request and close counters. */
  constructor({ verifyError, launchError } = {}) {
    this.verifyError = verifyError;
    this.launchError = launchError;
    this.verifyCalls = [];
    this.launchCalls = [];
    this.closeCalls = 0;
  }

  /** Record detached input and apply an optional verification error. */
  async verify(input) {
    this.verifyCalls.push(structuredClone(input));
    if (this.verifyError !== undefined) throw this.verifyError;
  }

  /** Record input and return a fixed fake process/endpoint handle whose close callback increments a counter. */
  async launch(input) {
    this.launchCalls.push(structuredClone(input));
    if (this.launchError !== undefined) throw this.launchError;
    return {
      processId: 4242,
      baseUrl: "http://127.0.0.1:4242/v1",
      routeToken: "provider-adapter-00000000-0000-4000-8000-000000000000",
      /** Record handle cleanup without terminating a process. */
      close: async () => {
        this.closeCalls += 1;
      },
    };
  }
}
