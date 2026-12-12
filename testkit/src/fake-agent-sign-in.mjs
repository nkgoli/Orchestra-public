/**
 * ADR-419: deterministic stand-in for the agents' own ACP sign-in. It never starts a connector or opens a browser: a
 * sign-in waits until the test finishes or fails it, or until its signal aborts, and each sign-out takes the next
 * scripted outcome. Failures carry the port's bounded codes.
 */
export class FakeAgentSignIn {
  calls = [];
  #running = new Map();
  #signOuts;
  #accountStatuses;

  /**
   * `signOuts` lists each sign-out's outcome in order: undefined succeeds, a code fails; an empty script succeeds.
   * ADR-496: `accountStatuses` lists each separate-account read in order: "signedIn", "signedOut", "unreadable" (no answer)
   * or "fails" (the read rejects); an empty script answers "signedOut".
   */
  constructor({ signOuts = [], accountStatuses = [] } = {}) {
    this.#signOuts = [...signOuts];
    this.#accountStatuses = [...accountStatuses];
  }

  /** Start a sign-in that stays open; an abort with reason "expired" fails it as expired, any other as cancelled. */
  signIn(runtimeKind, signal, account) {
    this.calls.push({ operation: "signIn", runtimeKind, ...(account === undefined ? {} : { account }) });
    const key = keyOf(runtimeKind, account);
    if (this.#running.has(key)) return Promise.reject(coded("AGENT_SIGN_IN_FAILED"));
    return new Promise((resolve, reject) => {
      const settle = (error) => {
        signal.removeEventListener("abort", abort);
        this.#running.delete(key);
        if (error === undefined) resolve(); else reject(error);
      };
      const abort = () => settle(coded(signal.reason === "expired" ? "AGENT_SIGN_IN_EXPIRED" : "AGENT_SIGN_IN_CANCELLED"));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      this.#running.set(key, settle);
    });
  }

  /** True while a sign-in for the agent (or one of its separate accounts) waits. */
  running(runtimeKind, account) {
    return this.#running.has(keyOf(runtimeKind, account));
  }

  /** The person finished signing in. */
  finish(runtimeKind, account) {
    this.#settle(keyOf(runtimeKind, account), undefined);
  }

  /** The connector reported the sign-in failed with `code`. */
  fail(runtimeKind, code = "AGENT_SIGN_IN_FAILED", account) {
    this.#settle(keyOf(runtimeKind, account), coded(code));
  }

  /** Sign out with the next scripted outcome. */
  async signOut(runtimeKind, account) {
    this.calls.push({ operation: "signOut", runtimeKind, ...(account === undefined ? {} : { account }) });
    const code = this.#signOuts.shift();
    if (code !== undefined) throw coded(code);
  }

  /** ADR-496: answer the next scripted separate-account read. */
  async accountStatus(runtimeKind, account) {
    this.calls.push({ operation: "accountStatus", runtimeKind, account });
    const next = this.#accountStatuses.shift() ?? "signedOut";
    if (next === "fails") throw new Error("FAKE_ACCOUNT_STATUS_FAILED");
    return next === "unreadable" ? undefined : next;
  }

  #settle(key, error) {
    const settle = this.#running.get(key);
    if (settle === undefined) throw new Error("FAKE_AGENT_SIGN_IN_NOT_RUNNING");
    settle(error);
  }
}

function keyOf(runtimeKind, account) {
  return account === undefined ? runtimeKind : `${runtimeKind}:${account}`;
}

function coded(code) {
  return Object.assign(new Error(code), { name: "AgentSignInError", code });
}
