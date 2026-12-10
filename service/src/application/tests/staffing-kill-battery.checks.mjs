// Exercises crash recovery at the staffing authority cutover against the real SQLite store.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";
import {
  cutoverInvariantViolation,
  replayStaffingTransition,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  // P3-23 — ADR-040 §4 crash battery for the staffing cutover.
  //
  // This is the exit-gate evidence the invariant tests in domain/tests/staffing.test.mjs
  // deliberately do not provide. Those drive a pure function; these SIGKILL a real process
  // mid-cutover against the real SQLite event store, recover, and prove the two failures
  // §4 exists to prevent never appear:
  //
  //   dual authority  — successor committed while the predecessor may still act
  //   orphaned owner  — predecessor fenced with nobody holding the duty
  //
  // Both kill points are inside commitCutover and are deterministic: the worker SIGKILLs
  // itself at the exact byte, so this test does not depend on winning a race.

  const WORKER = fileURLToPath(new URL("./staffing-kill-worker.mjs", import.meta.url));

  /** Create isolated persistence and projection files for one crash-recovery case. */
  function tmp() {
    const dir = mkdtempSync(join(tmpdir(), "staffing-kill-"));
    return {
      dir,
      dbPath: join(dir, "events.db"),
      grantFile: join(dir, "grants.json"),
      ackFile: join(dir, "acks.log"),
    };
  }

  /** Read the worker's durable projection acknowledgements. */
  const acks = (f) =>
    existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];

  /** Read the projected grants, defaulting to an empty authority ledger. */
  const ledger = (f) =>
    existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { revoked: [], issued: {} };

  /** Run the worker at a deterministic failure boundary. */
  function run(t, { killPoint, seed, idBase }) {
    return spawnSync(process.execPath, ["--no-warnings", WORKER], {
      env: {
        ...process.env,
        DB_PATH: t.dbPath,
        GRANT_FILE: t.grantFile,
        ACK_FILE: t.ackFile,
        KILL_POINT: killPoint,
        SEED: seed ? "1" : "0",
        ID_BASE: String(idBase ?? 0),
      },
      stdio: "ignore",
    });
  }

  /** Replay the persisted aggregate exactly as the service would on recovery. */
  async function recoveredModel(dbPath) {
    const events = new SqliteEventStore({ dbPath });
    const stored = await events.loadAggregate({
      tenantId: "t1",
      aggregateType: "staffing_transition",
      aggregateId: "stf_1",
    });
    events.close();
    return { model: replayStaffingTransition(stored), count: stored.length };
  }

  /** Every prefix of the log must satisfy §4, not just the final state. */
  async function assertEveryPrefixClean(dbPath) {
    const events = new SqliteEventStore({ dbPath });
    const stored = await events.loadAggregate({
      tenantId: "t1",
      aggregateType: "staffing_transition",
      aggregateId: "stf_1",
    });
    events.close();
    for (let i = 1; i <= stored.length; i += 1) {
      assert.equal(
        cutoverInvariantViolation(replayStaffingTransition(stored.slice(0, i))),
        undefined,
        `prefix of ${i} events violated ADR-040 §4`,
      );
    }
    return stored.length;
  }

  // ---------------------------------------------------------------------------
  // Kill BEFORE the cutover commits
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §4: SIGKILL after atomic cutover and before grant materialization preserves one owner", async () => {
    const t = tmp();
    try {
      const killed = run(t, { killPoint: "beforeMaterialize", seed: true });
      assert.notEqual(killed.status, 0, "worker was killed, not exited cleanly");
      assert.ok(!acks(t.ackFile).includes("cutover"), "materialization was never acknowledged");

      // Authority committed atomically even though the external projection did nothing.
      assert.deepEqual(ledger(t.grantFile).revoked, []);
      const before = await recoveredModel(t.dbPath);
      assert.equal(before.model.state, "verifying");
      assert.equal(before.model.predecessorFenced, true);
      assert.equal(before.model.successorAttemptId, "stf_1:successor:4");
      assert.equal(before.model.grantSwap.generation, 5);
      assert.equal(cutoverInvariantViolation(before.model), undefined);

      // Recovery materializes the already-committed generation.
      const recovered = run(t, { killPoint: "none", seed: false, idBase: 100 });
      assert.equal(recovered.status, 0, "recovery leg completed");

      const after = await recoveredModel(t.dbPath);
      assert.equal(after.model.state, "verifying");
      assert.equal(after.model.predecessorFenced, true);
      assert.equal(after.model.successorAttemptId, "stf_1:successor:4");
      await assertEveryPrefixClean(t.dbPath);

      // Exactly one successor was ever granted.
      assert.deepEqual(Object.keys(ledger(t.grantFile).issued), ["stf_1:successor:4"]);
    } finally {
      rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // ---------------------------------------------------------------------------
  // Kill AFTER the cutover commits
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §4: SIGKILL mid-materialization leaves committed authority intact", async () => {
    const t = tmp();
    try {
      const killed = run(t, { killPoint: "midMaterialize", seed: true });
      assert.notEqual(killed.status, 0, "worker was killed, not exited cleanly");

      // The cutover committed, so fencing and the successor arrived together — the
      // predecessor is fenced but the duty is held, not orphaned.
      const before = await recoveredModel(t.dbPath);
      assert.equal(before.model.predecessorFenced, true);
      assert.equal(before.model.successorAttemptId, "stf_1:successor:4");
      assert.equal(cutoverInvariantViolation(before.model), undefined);
      assert.ok(ledger(t.grantFile).revoked.includes("att-pred"));
      // Successor credentials had not been projected yet: recovery closes this projection
      // gap while committed grant generation already determines authority.
      assert.deepEqual(Object.keys(ledger(t.grantFile).issued), []);

      const recovered = run(t, { killPoint: "none", seed: false, idBase: 100 });
      assert.equal(recovered.status, 0, "recovery leg completed");

      // Deterministic identity means recovery grants the SAME successor rather than
      // creating a second one.
      assert.deepEqual(Object.keys(ledger(t.grantFile).issued), ["stf_1:successor:4"]);
      const after = await recoveredModel(t.dbPath);
      assert.equal(after.model.successorAttemptId, "stf_1:successor:4");
      assert.equal(
        after.count,
        before.count,
        "recovery deduplicated the cutover rather than appending a second one",
      );
      await assertEveryPrefixClean(t.dbPath);
    } finally {
      rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  // ---------------------------------------------------------------------------
  // Repeated kills at the same boundary
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §4: repeated kills at the cutover boundary still produce exactly one successor", async () => {
    const t = tmp();
    try {
      run(t, { killPoint: "beforeMaterialize", seed: true });
      for (let i = 0; i < 3; i += 1) {
        const killed = run(t, { killPoint: "midMaterialize", seed: false, idBase: 100 * (i + 1) });
        // After the first success the cutover deduplicates, so later legs may exit 0.
        assert.ok(
          killed.status !== null || killed.signal !== null,
          "worker reached a terminal exit or signal",
        );
        const { model } = await recoveredModel(t.dbPath);
        assert.equal(
          cutoverInvariantViolation(model),
          undefined,
          `kill iteration ${i} violated §4`,
        );
      }

      const done = run(t, { killPoint: "none", seed: false, idBase: 900 });
      assert.equal(done.status, 0);
      assert.deepEqual(Object.keys(ledger(t.grantFile).issued), ["stf_1:successor:4"]);
      await assertEveryPrefixClean(t.dbPath);
    } finally {
      rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}
