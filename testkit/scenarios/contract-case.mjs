// NFR-REL-001 / P10TEST-01: an assertion step, not a test registrar or reporter.
// Scenario entry points use node:test/Vitest directly. Cases retain their own
// deadline, diagnostic label and cleanup so consolidation cannot leak fixtures.
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout, clearTimeout } from "node:timers";

/** Failures recorded by cases of the enclosing runContractModule call. */
const moduleFailures = new AsyncLocalStorage();

/**
 * Run a checks module so one failing case never hides later ones: each case failure is
 * recorded, every case still runs, and all failures are thrown together at the end.
 */
export async function runContractModule(verify) {
  const failures = [];
  try {
    await moduleFailures.run(failures, verify);
  } catch (error) {
    // A throw outside any case still ends the module, after the recorded case failures.
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    const summary = failures.map((error) => (error instanceof Error ? error.message : String(error)).split("\n")[0]).join("\n");
    throw new AggregateError(failures, `${failures.length} contract failures:\n${summary}`, { cause: failures[0] });
  }
}

/** Run one named assertion with optional deadlines; always run registered cleanup and report all failures together. */
export async function assertContractCase(name, optionsOrBody, suppliedBody, timers = { setTimeout, clearTimeout }) {
  const options = typeof optionsOrBody === "function" ? {} : optionsOrBody;
  const body = typeof optionsOrBody === "function" ? optionsOrBody : suppliedBody;
  if (typeof name !== "string" || typeof body !== "function") throw new TypeError("A named assertion body is required");
  for (const key of Object.keys(options)) {
    if (key !== "timeout") throw new Error(`Unsupported contract-case option: ${key}`);
  }
  const cleanups = [];
  const controller = new AbortController();
  const failures = [];
  const diagnostics = [];
  if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout <= 0)) throw new Error("Invalid case deadline");
  const context = {
    signal: controller.signal,

    /** Register cleanup in execution order even when the assertion later fails. */
    after(cleanup) { cleanups.push(cleanup); },

    /** Retain case-local context for a failure report without emitting successful-case noise. */
    diagnostic(message) { diagnostics.push(String(message)); },
  };

  /** Race one case or cleanup step against its deadline and release its timer in every outcome. */
  async function bounded(action, stage) {
    let timer;
    try {
      const execution = Promise.resolve().then(action);
      if (options.timeout === undefined) return await execution;
      return await Promise.race([execution, new Promise((_, reject) => {
        timer = timers.setTimeout(() => {
          controller.abort();
          reject(new Error(`Contract ${stage} exceeded its ${options.timeout} ms deadline`));
        }, options.timeout);
      })]);
    } finally {
      timers.clearTimeout(timer);
    }
  }
  // A case nested inside a case body fails its enclosing case rather than the module collector.
  try {
    await moduleFailures.exit(() => bounded(() => body(context), "case"));
  } catch (error) {
    failures.push(error);
  } finally {
    // node:test executes after hooks in registration order; preserve that order.
    for (const cleanup of cleanups) {
      try { await moduleFailures.exit(() => bounded(() => cleanup(context), "cleanup")); } catch (error) { failures.push(error); }
    }
  }
  if (failures.length) {
    const details = failures.map((error) => error instanceof Error ? error.message : String(error)).join("; ");
    const error = new AggregateError(failures, `Contract case failed: ${name}: ${details}${diagnostics.length ? `\n${diagnostics.join("\n")}` : ""}`, { cause: failures[0] });
    const collector = moduleFailures.getStore();
    if (collector === undefined) throw error;
    collector.push(error);
  }
}
