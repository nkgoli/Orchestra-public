/** Node Preview fixture returns supplied sessions without launching servers or checking endpoints. */

/** Queue shallow-copied sessions and record Preview start inputs. */
export class FakeNodeWebPreviewRuntime {
  calls = [];
  #sessions = [];

  /** Shallow-copy session objects so injected functions and nested test controls retain identity. */
  constructor(sessions = []) {
    this.#sessions = sessions.map((session) => ({ ...session }));
  }

  /** Record detached input and consume one session, rejecting an exhausted queue. */
  async start(input) {
    this.calls.push(["start", structuredClone(input)]);
    const session = this.#sessions.shift();
    if (session === undefined) {
      throw new Error("FAKE_NODE_PREVIEW_SESSION_UNAVAILABLE");
    }
    return session;
  }
}
