// Runs the complete staffing transition crash matrix across every reachable state.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StaffingService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";
import {
  TRANSITION_STATES,
  cutoverInvariantViolation,
  replayStaffingTransition,
} from "../../../dist/domain/index.js";
import { drivePath } from "./staffing-transition-drive.mjs";
import {
  COMMITS_CUTOVER,
  COVERED_STATES,
  PATHS,
  TERMINAL_STATE,
  successorIdFor,
} from "./staffing-transition-paths.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Verify every pre- and post-append crash boundary with deterministic recovery. */
export async function verifyContract() {
  // P3-39 — the ADR-040 A4.4 crash matrix.
  //
  // The Phase 3 exit gate asks for kills at *every* A4.4 transition state, not only the
  // cutover boundary that staffing-kill-battery.test.mjs covers. This battery drives every
  // command path through the machine and, for each transition on each path, SIGKILLs a real
  // process immediately before and immediately after the event-store append that advances the
  // aggregate. Those two points bracket the only window in which a crash can produce a
  // different durable outcome.
  //
  // After each kill it recovers in-process against the same SQLite file, replaying the
  // identical command sequence with the identical idempotency keys — the retry a crashed
  // caller actually performs — and asserts:
  //
  //   * every prefix of the log satisfies ADR-040 §4 (no dual authority, no orphaned owner)
  //   * the aggregate replays to the path's terminal state
  //   * the log is exactly as long as the path, so no step committed twice
  //   * a cutover path granted exactly one successor, ever

  const WORKER = fileURLToPath(
    new URL("./staffing-transition-kill-worker.mjs", import.meta.url),
  );

  const AUTHORITY = {
    tenantId: "t1",
    projectId: "p1",
    actor: { kind: "user", id: "human:alex" },
    correlationId: "c",
    classification: ["internal"],
  };

  /** Create isolated durable event, grant, and acknowledgement files. */
  function tmp() {
    const dir = mkdtempSync(join(tmpdir(), "a44-kill-"));
    return {
      dir,
      dbPath: join(dir, "events.db"),
      grantFile: join(dir, "grants.json"),
      ackFile: join(dir, "acks.log"),
      cleanup: () =>
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    };
  }

  /** Read projected grants, defaulting to an empty ledger. */
  const ledger = (f) =>
    existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { revoked: [], issued: {} };

  /** Launch the kill worker at one named path boundary. */
  function killRun(t, { pathName, killAt, idBase }) {
    return spawnSync(process.execPath, ["--no-warnings", WORKER], {
      env: {
        ...process.env,
        DB_PATH: t.dbPath,
        GRANT_FILE: t.grantFile,
        ACK_FILE: t.ackFile,
        PATH_NAME: pathName,
        KILL_AT: killAt,
        ID_BASE: String(idBase ?? 0),
      },
      stdio: "ignore",
    });
  }

  /** Recover the way a restarted caller does: same path, same keys, fresh store handle. */
  async function recover(t, pathName, idBase) {
    const store = new SqliteEventStore({ dbPath: t.dbPath });
    let n = idBase;
    const service = new StaffingService({
      events: store,
      clock: { now: () => "2026-07-25T00:00:00.000Z" },
      eventIds: { nextId: () => `evt_${(n += 1)}` },
      grants: {
        /** Idempotently project predecessor revocation. */
        async revokeGrants({ attemptId }) {
          const l = ledger(t.grantFile);
          if (!l.revoked.includes(attemptId)) l.revoked.push(attemptId);
          writeLedger(t.grantFile, l);
        },
        /** Idempotently project the deterministic successor grant. */
        async issueGrants({ successorAttemptId, targetRoleVersion }) {
          const l = ledger(t.grantFile);
          const existing = l.issued[successorAttemptId];
          if (existing !== undefined) return existing;
          const issued = {
            grantIds: [`${successorAttemptId}:grant:1`],
            roleVersion: targetRoleVersion,
            issuedAt: "2026-07-25T00:00:00.000Z",
          };
          l.issued[successorAttemptId] = issued;
          writeLedger(t.grantFile, l);
          return issued;
        },
      },
      activation: {

        /** Report every admission agreement as converged after recovery. */
        async observeAgreement() {
          return {
            committedStaffingState: true,
            contextReceipt: true,
            grants: true,
            attemptLease: true,
            workflowBinding: true,
          };
        },
      },
    });
    const outcomes = await drivePath(pathName, service, AUTHORITY, undefined);
    const stored = await store.loadAggregate({
      tenantId: "t1",
      aggregateType: "staffing_transition",
      aggregateId: "stf_1",
    });
    store.close();
    return { outcomes, stored };
  }

  /** Replace the small projection ledger used by the worker. */
  const writeLedger = (file, value) => writeFileSync(file, JSON.stringify(value));

  /** ADR-040 §4 must hold at every prefix, not merely at the end. */
  function assertEveryPrefixClean(stored, label) {
    // An empty aggregate is the legal state after a kill before the genesis append.
    if (stored.length === 0) return;
    for (let i = 1; i <= stored.length; i += 1) {
      assert.equal(
        cutoverInvariantViolation(replayStaffingTransition(stored.slice(0, i))),
        undefined,
        `${label}: prefix of ${i} events violated ADR-040 §4`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Coverage: the matrix must actually reach every state a command can produce
  // ---------------------------------------------------------------------------

  await assertContractCase("P3-39: the paths reach every command-reachable A4.4 state", () => {
    const declared = new Set(COVERED_STATES);
    const all = new Set(TRANSITION_STATES);

    // `failed` has no command that produces it — applyCommand never advances to it — so it is
    // not reachable by this matrix. Naming it here means a future command that *does* produce
    // it fails this assertion instead of silently going untested.
    const unreachableByCommand = new Set(["failed"]);

    for (const state of all) {
      assert.ok(
        declared.has(state) || unreachableByCommand.has(state),
        `state ${state} is neither covered by a path nor declared command-unreachable`,
      );
    }
    for (const state of declared) {
      assert.ok(all.has(state), `covered state ${state} is not a TRANSITION_STATE`);
    }
  });

  await assertContractCase("P3-39: every declared path replays to its terminal state with no kill", async () => {
    for (const pathName of Object.keys(PATHS)) {
      const t = tmp();
      try {
        const { stored } = await recover(t, pathName, 0);
        assert.equal(
          replayStaffingTransition(stored).state,
          TERMINAL_STATE[pathName],
          `${pathName} did not reach its terminal state`,
        );
        assert.equal(
          stored.length,
          PATHS[pathName].length,
          `${pathName} committed a different number of events than it has steps`,
        );
        assertEveryPrefixClean(stored, pathName);
      } finally {
        t.cleanup();
      }
    }
  });

  // ---------------------------------------------------------------------------
  // The matrix: kill before and after the append of every transition on every path
  // ---------------------------------------------------------------------------

  for (const pathName of Object.keys(PATHS)) {
    for (const [stepIndex, step] of PATHS[pathName].entries()) {
      for (const when of ["before", "after"]) {
        await assertContractCase(`ADR-040 §4: SIGKILL ${when} the ${pathName}/${step.key} append recovers cleanly`, async () => {
          const t = tmp();
          try {
            const killed = killRun(t, {
              pathName,
              killAt: `${step.key}:${when}`,
              idBase: 0,
            });
            assert.notEqual(
              killed.status,
              0,
              `worker completed instead of dying at ${step.key}:${when}`,
            );

            // Whatever landed on disk must already be legal — recovery is not what makes it so.
            const pre = new SqliteEventStore({ dbPath: t.dbPath });
            const before = await pre.loadAggregate({
              tenantId: "t1",
              aggregateType: "staffing_transition",
              aggregateId: "stf_1",
            });
            pre.close();

            // The kill landed on the intended byte, not somewhere earlier.
            //
            // Without this the matrix would pass vacuously: a worker that died of an import
            // error also exits non-zero, and every subsequent assertion would then be checking
            // an empty aggregate. Each step appends exactly one event, so the committed count
            // pins the kill point exactly.
            assert.equal(
              before.length,
              when === "before" ? stepIndex : stepIndex + 1,
              `${pathName}/${step.key}:${when} died at the wrong point — ` +
                `${before.length} events committed`,
            );

            assertEveryPrefixClean(before, `${pathName}/${step.key}:${when} pre-recovery`);

            const { stored } = await recover(t, pathName, 500);

            assert.equal(
              replayStaffingTransition(stored).state,
              TERMINAL_STATE[pathName],
              `${pathName}/${step.key}:${when} did not recover to its terminal state`,
            );
            assert.equal(
              stored.length,
              PATHS[pathName].length,
              `${pathName}/${step.key}:${when} committed a step twice`,
            );
            assertEveryPrefixClean(stored, `${pathName}/${step.key}:${when}`);

            if (COMMITS_CUTOVER.has(pathName)) {
              assert.deepEqual(
                Object.keys(ledger(t.grantFile).issued),
                [successorIdFor(pathName)],
                `${pathName}/${step.key}:${when} did not grant exactly one successor`,
              );
            }
          } finally {
            t.cleanup();
          }
        });
      }
    }
  }
}
