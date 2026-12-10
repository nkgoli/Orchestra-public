/** Deterministic native command owner: output, exit, cancellation and missing stop proof. */
import { EventEmitter } from "node:events";

export class FakeCommandProcesses {
  launches = [];
  stopConfirmed = true;
  launch = input => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const owner = { input, child, stops: 0,
      output: (text, stream = "stdout") => child[stream].emit("data", Buffer.from(text)),
      complete: (code = 0) => { child.emit("exit", code, null); child.emit("close", code, null); },
      stop: async () => {
        owner.stops += 1;
        if (!this.stopConfirmed) throw new Error("COMMAND_PROCESS_STOP_UNCONFIRMED");
        child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL");
      },
    };
    this.launches.push(owner);
    return owner;
  };
}

/** Callbacks run in deadline order; no wall clock or sleeps. */
export function fakeDeadlineClock() {
  let now = 0, serial = 0;
  const pending = new Map();
  return { now: () => now,
    schedule(fn, delay) { const id = ++serial; pending.set(id, { at: now + delay, fn }); return id; },
    unschedule(id) { pending.delete(id); },
    get pendingCount() { return pending.size; },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = [...pending].filter(([, value]) => value.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; pending.delete(next[0]); next[1].fn();
      }
      now = until;
    },
  };
}
