/** One executing prompt per native conversation. Queued delivery never replaces the
 * active event owner; cancellation keeps the lane until execution actually settles. */
export class ConversationTurnQueue {
  #lanes = new Map();

  constructor({ schedule = setImmediate, scheduleDeadline = setTimeout, clearDeadline = clearTimeout } = {}) {
    this.schedule = schedule;
    this.scheduleDeadline = scheduleDeadline;
    this.clearDeadline = clearDeadline;
  }

  /** Reserve before returning so concurrent controller requests cannot both start. */
  enqueue(sessionKey, job) {
    let lane = this.#lanes.get(sessionKey);
    if (!lane) {
      lane = { active: undefined, pending: [], discarded: [], stopping: false };
      this.#lanes.set(sessionKey, lane);
    }
    if (lane.stopping) throw queueError("ACP_RUNTIME_CANCELLATION_PENDING");
    const queued = lane.active !== undefined;
    const entry = { ...job, controller: new AbortController() };
    entry.settled = new Promise(resolve => { entry.resolve = resolve; });
    if (queued) {
      lane.pending.push(entry);
      // A native refusal can take time to return. Its fallback keeps the input's
      // original admission order beside follow-ups reserved during that wait.
      lane.pending.sort((left, right) => Number.isSafeInteger(left.ordinal) && Number.isSafeInteger(right.ordinal)
        ? left.ordinal - right.ordinal : 0);
      try { entry.queued?.(); }
      catch (error) {
        // A rejected admission must not leave native work behind its missing
        // receipt. The active predecessor retains its own lane and outcome.
        lane.pending.splice(lane.pending.indexOf(entry), 1);
        entry.controller.abort();
        entry.resolve();
        throw error;
      }
    } else this.#start(sessionKey, lane, entry);
    return { queued };
  }

  /** Native injection may join only the captured active lane, without overtaking
   * already queued input. Unknown injection keeps the lane fenced. */
  trySteer(sessionKey, operation) {
    const lane = this.#lanes.get(sessionKey);
    if (lane?.stopping) throw queueError("ACP_RUNTIME_CANCELLATION_PENDING");
    const active = lane?.active;
    if (!active || active.finishing || lane.pending.length > 0) return undefined;
    const delivery = Promise.resolve(active.steeringTail).then(() => {
      if (lane.stopping) throw queueError("ACP_RUNTIME_CANCELLATION_PENDING");
      return operation(active.controller.signal);
    })
      .catch(error => { lane.stopping = true; throw error; });
    active.steeringTail = delivery;
    active.deliveries ??= new Set();
    active.deliveries.add(delivery);
    void delivery.finally(() => active.deliveries.delete(delivery)).catch(() => {});
    return delivery;
  }

  /** Join injection decisions before the native terminal is published or a tail
   * can start. The signal identifies this exact lane, never its successor. */
  async settleSteering(sessionKey, signal) {
    const active = this.#lanes.get(sessionKey)?.active;
    if (!active || active.controller.signal !== signal) return;
    active.finishing = true;
    await Promise.allSettled([...(active.deliveries ?? [])]);
  }

  /** Drop unstarted work immediately, but do not release the active lane on an
   * abort acknowledgement alone. A timed-out join leaves the lane fenced. */
  async cancel(sessionKey, cancelNative, timeoutMs) {
    const lane = this.#lanes.get(sessionKey);
    if (!lane) return;
    if (lane.cancellation) return lane.cancellation;
    lane.stopping = true;
    const active = lane.active;
    active?.controller.abort();
    this.#discard(lane);
    const cancellation = (async () => {
      let timer;
      try {
        await Promise.race([
          Promise.all([cancelNative(), active?.settled]),
          new Promise((_, reject) => {
            timer = this.scheduleDeadline(() => reject(queueError("ACP_RUNTIME_CANCEL_OUTCOME_UNCERTAIN")), timeoutMs);
          }),
        ]);
        if (lane.active === undefined && this.#lanes.get(sessionKey) === lane) this.#lanes.delete(sessionKey);
        lane.stopping = false;
      } finally { if (timer !== undefined) this.clearDeadline(timer); }
    })();
    lane.cancellation = cancellation;
    try { await cancellation; }
    finally { if (lane.cancellation === cancellation) lane.cancellation = undefined; }
  }

  /** Reserve a turn synchronously; defer adapter work until its acceptance can return. */
  #start(sessionKey, lane, entry) {
    lane.active = entry;
    this.schedule(async () => {
      let completed = false;
      try {
        if (!entry.controller.signal.aborted) entry.started?.();
        const outcome = await entry.run(entry.controller.signal);
        completed = outcome?.status === "completed";
      } catch (error) {
        lane.stopping = true;
        try { entry.failed?.(error); }
        catch { /* Observer failure cannot interrupt native settlement below. */ }
      }
      finally {
        await this.settleSteering(sessionKey, entry.controller.signal);
        lane.active = undefined;
        entry.resolve();
        if (!completed || lane.stopping) this.#discard(lane);
        this.#notifyDiscarded(lane);
        const next = lane.pending.shift();
        if (next) this.#start(sessionKey, lane, next);
        else if (!lane.stopping) this.#lanes.delete(sessionKey);
      }
    });
  }

  #discard(lane) {
    for (const entry of lane.pending.splice(0)) {
      entry.controller.abort();
      lane.discarded.push(entry);
    }
    if (!lane.active) this.#notifyDiscarded(lane);
  }

  #notifyDiscarded(lane) {
    for (const entry of lane.discarded.splice(0)) {
      try { entry.discarded?.(); }
      catch { lane.stopping = true; }
      finally { entry.resolve(); }
    }
  }
}

function queueError(code) { return Object.assign(new Error(code), { code }); }
