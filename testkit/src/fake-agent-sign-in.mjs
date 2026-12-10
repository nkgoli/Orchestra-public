/**
 * ADR-419: deterministic stand-in for the agents' own ACP sign-in. It never starts a connector or opens a browser: a
 * sign-in waits until the test finishes or fails it, or until its signal aborts, and each sign-out takes the next
 * scripted outcome. Failures carry the port's bounded codes.
 */
export class FakeAgentSignIn {
  calls = [];
  #running = new Map();
  #signOuts;

  /** `signOuts` lists each sign-out's outcome in order: undefined succeeds, a code fails; an empty script succeeds. */
  constructor({ signOuts = [] } = {}) {
    this.#signOuts = [...signOuts];
  }

  /** Start a sign-in that stays open; an abort with reason "expired" fails it as expired, any other as cancelled. */
  signIn(runtimeKind, signal) {
    this.calls.push({ operation: "signIn", runtimeKind });
    if (this.#running.has(runtimeKind)) return Promise.reject(coded("AGENT_SIGN_IN_FAILED"));
    return new Promise((resolve, reject) => {
      const settle = (error) => {
        signal.removeEventListener("abort", abort);
        this.#running.delete(runtimeKind);
        if (error === undefined) resolve(); else reject(error);
      };
      const abort = () => settle(coded(signal.reason === "expired" ? "AGENT_SIGN_IN_EXPIRED" : "AGENT_SIGN_IN_CANCELLED"));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      this.#running.set(runtimeKind, settle);
    });
  }

  /** True while a sign-in for the agent waits. */
  running(runtimeKind) {
    return this.#running.has(runtimeKind);
  }

  /** The person finished signing in. */
  finish(runtimeKind) {
    this.#settle(runtimeKind, undefined);
  }

  /** The connector reported the sign-in failed with `code`. */
  fail(runtimeKind, code = "AGENT_SIGN_IN_FAILED") {
    this.#settle(runtimeKind, coded(code));
  }

  /** Sign out with the next scripted outcome. */
  async signOut(runtimeKind) {
    this.calls.push({ operation: "signOut", runtimeKind });
    const code = this.#signOuts.shift();
    if (code !== undefined) throw coded(code);
  }

  #settle(runtimeKind, error) {
    const settle = this.#running.get(runtimeKind);
    if (settle === undefined) throw new Error("FAKE_AGENT_SIGN_IN_NOT_RUNNING");
    settle(error);
  }
}

function coded(code) {
  return Object.assign(new Error(code), { name: "AgentSignInError", code });
}
