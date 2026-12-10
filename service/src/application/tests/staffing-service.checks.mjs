// Verifies persisted staffing transitions, atomic cutover, grants, and admission.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaffingService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";
import {
  cutoverInvariantViolation,
  replayStaffingTransition,
} from "../../../dist/domain/index.js";
import { FakeStaffingActivation, FakeStaffingGrants } from "@orchestra/testkit";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run clean-path staffing contracts against the real SQLite event store. */
export async function verifyContract() {
  // P3-23 — StaffingService over the real SQLite event store (ADR-040, ADR-041).
  //
  // These are end-to-end persistence tests, not the crash battery. The battery lives in
  // staffing-kill-battery.test.mjs and drives the same service through SIGKILL; what is
  // proven here is that a *clean* run produces a log which replays to the same model, and
  // that the §4 invariant holds across every committed state.

  /** Create an isolated service with fake grants and activation observation. */
  function fresh() {
    const dir = mkdtempSync(join(tmpdir(), "staffing-"));
    const events = new SqliteEventStore({ dbPath: join(dir, "events.db") });
    const grants = new FakeStaffingGrants();
    const activation = new FakeStaffingActivation();
    let n = 0;
    const service = new StaffingService({
      events,
      grants,
      activation,
      clock: { now: () => "2026-07-25T00:00:00.000Z" },
      eventIds: { nextId: () => `evt_${(n += 1)}` },
    });
    return {
      service,
      events,
      grants,
      activation,
      cleanup: () => {
        events.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  /** Build authenticated human authority; command fields cannot replace it. */
  const authority = (actorId = "human:alex") => ({
    tenantId: "t1",
    projectId: "p1",
    actor: { kind: "user", id: actorId },
    correlationId: "c",
    classification: ["internal"],
  });

  const proposal = {
    transitionId: "stf_1",
    scopeId: "scope-1",
    requestedBy: "ignored-by-the-server",
    sourceRoleVersion: "role@1",
    predecessorAttemptId: "att-pred",
    targetRoleVersion: "role@2",
    boundary: "checkpoint",
    idempotencyKey: "p1",
    expectedVersions: {},
  };

  let key = 0;

  /** Issue a unique idempotency envelope for the next transition command. */
  const envelope = (extra = {}) => {
    key += 1;
    return {
      idempotencyKey: `k${key}`,
      idempotencyFingerprint: `fp${key}`,
      transitionId: "stf_1",
      ...extra,
    };
  };

  /** Drive a transition to `applying`, the state immediately before cutover. */
  async function toApplying(service) {
    await service.propose({ ...envelope(), proposal }, authority());
    await service.apply({ ...envelope(), command: { kind: "evaluate" } }, authority());
    await service.apply(
      { ...envelope(), command: { kind: "evaluated", outcome: "eligible" } },
      authority(),
    );
    await service.apply({ ...envelope(), command: { kind: "boundaryReached" } }, authority());
    await service.apply({ ...envelope(), command: { kind: "quiesced" } }, authority());
  }

  /** Replay the authoritative staffing model from committed events. */
  const loadModel = async (events) =>
    replayStaffingTransition(
      await events.loadAggregate({
        tenantId: "t1",
        aggregateType: "staffing_transition",
        aggregateId: "stf_1",
      }),
    );

  // ---------------------------------------------------------------------------
  // P3-34 F2 — append conflicts are failures, never silent successes
  // ---------------------------------------------------------------------------

  /** Force the next append to lose the version race, as a concurrent command would. */
  function withStolenVersion(t) {
    const real = t.events.append.bind(t.events);
    t.events.append = async (request) =>
      real({ ...request, expectedVersion: request.expectedVersion + 1 });
  }

  // ---------------------------------------------------------------------------
  // ADR-040 verification 1 — the aggregate persists and replays
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040: a proposed transition persists and replays to the same model", async () => {
    const t = fresh();
    try {
      const result = await t.service.propose({ ...envelope(), proposal }, authority());
      assert.ok(result.ok);
      assert.equal(result.append.status, "appended");

      // JSON drops absent-valued keys, so the replayed model is compared modulo
      // undefined-vs-missing. Reads are unaffected — both answer `undefined` — and
      // `cutoverInvariantViolation` depends on exactly that equivalence.
      const replayed = await loadModel(t.events);
      assert.deepEqual(replayed, JSON.parse(JSON.stringify(result.model)));
      assert.equal(replayed.state, "proposed");
      assert.equal(replayed.version, 0);
      assert.equal(replayed.successorAttemptId, undefined);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-040 §2: the requester is server-derived, not taken from the command", async () => {
    const t = fresh();
    try {
      // The proposal claims someone else; the authority is what must win.
      await t.service.propose({ ...envelope(), proposal }, authority("human:real"));
      const events = await t.events.loadAggregate({
        tenantId: "t1",
        aggregateType: "staffing_transition",
        aggregateId: "stf_1",
      });
      assert.equal(events[0].actor.id, "human:real");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-040 §8: a stale command is rejected on version, not applied", async () => {
    const t = fresh();
    try {
      await t.service.propose({ ...envelope(), proposal }, authority());
      await t.service.apply({ ...envelope(), command: { kind: "evaluate" } }, authority());
      // `accept` is invalid from `evaluating`; it must produce no event at all.
      const before = (await loadModel(t.events)).version;
      const result = await t.service.apply(
        { ...envelope(), command: { kind: "accept" } },
        authority(),
      );
      assert.ok(!result.ok);
      assert.equal(result.rejection, "invalidTransition");
      assert.equal((await loadModel(t.events)).version, before, "refused command left no trace");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("14.2: replaying the same command with the same key deduplicates", async () => {
    const t = fresh();
    try {
      const cmd = { ...envelope(), proposal };
      const first = await t.service.propose(cmd, authority());
      const second = await t.service.propose(cmd, authority());
      assert.equal(first.append.status, "appended");
      assert.equal(second.append.status, "deduplicated");
      const events = await t.events.loadAggregate({
        tenantId: "t1",
        aggregateType: "staffing_transition",
        aggregateId: "stf_1",
      });
      assert.equal(events.length, 1, "retry added no second event");
    } finally {
      t.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // ADR-040 verification 2-4 — the cutover is one transaction
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §4: cutover fences the predecessor and names the successor in ONE event", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      const before = await loadModel(t.events);
      assert.equal(before.state, "applying");
      assert.equal(before.predecessorFenced, false);
      assert.equal(before.successorAttemptId, undefined);

      const result = await t.service.commitCutover(
        envelope(),
        authority(),
      );
      assert.ok(result.ok);

      const after = await loadModel(t.events);
      // Both facts arrived together: there is no version in this log where one holds
      // without the other.
      assert.equal(after.version, before.version + 1);
      assert.equal(after.predecessorFenced, true);
      // Generation 4: propose(0) → evaluate(1) → evaluated(2) → boundaryReached(3) →
      // quiesced(4). The identity is a function of that number, which is why a replay of
      // the same log cuts over to the same successor rather than a second one.
      assert.equal(after.successorAttemptId, "stf_1:successor:4");
      assert.equal(cutoverInvariantViolation(after), undefined);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-040 §4: every committed version satisfies the cutover invariant", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      await t.service.commitCutover(
        envelope(),
        authority(),
      );
      await t.service.apply({ ...envelope(), command: { kind: "verified" } }, authority());

      const events = await t.events.loadAggregate({
        tenantId: "t1",
        aggregateType: "staffing_transition",
        aggregateId: "stf_1",
      });
      // Replay every prefix: no intermediate state may show dual authority or an orphan.
      for (let i = 1; i <= events.length; i += 1) {
        const model = replayStaffingTransition(events.slice(0, i));
        assert.equal(
          cutoverInvariantViolation(model),
          undefined,
          `prefix of ${i} events violated §4`,
        );
      }
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-040 §6: the predecessor stays fenced through rollback", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      await t.service.commitCutover(
        envelope(),
        authority(),
      );
      const failed = await t.service.apply(
        {
          ...envelope(),
          command: { kind: "verificationFailed", reason: "grants never converged" },
        },
        authority(),
      );
      assert.ok(failed.ok);
      assert.equal(failed.model.state, "rolledBack");
      // Unfencing on failure would recreate dual authority exactly when the system is
      // least certain, so it is not expressible.
      assert.equal(failed.model.predecessorFenced, true);
    } finally {
      t.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // ADR-041 verification 5-6 — grants are issued fresh, never transferred
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-041 §5: committed grant swap materializes revoke then fresh issue", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      await t.service.commitCutover(
        envelope(),
        authority(),
      );
      const kinds = t.grants.calls.map((c) => c.kind);
      assert.deepEqual(kinds, ["revoke", "issue"]);
      assert.ok(t.grants.wasRevoked("att-pred"));
      const model = await loadModel(t.events);
      assert.equal(model.grantSwap.predecessorAttemptId, "att-pred");
      assert.equal(model.grantSwap.targetRoleVersion, "role@2");
      assert.equal(model.grantSwap.generation, model.version);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-041 §5: successor grants derive from the target role, sharing nothing with the predecessor", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      const result = await t.service.commitCutover(
        envelope(),
        authority(),
      );
      assert.ok(result.ok);
      const issued = t.grants.grantsFor(result.model.successorAttemptId);
      assert.equal(issued.roleVersion, "role@2", "derived from the target, not the source");
      for (const id of issued.grantIds) {
        assert.ok(!id.includes("att-pred"), `grant ${id} carries predecessor identity`);
      }
    } finally {
      t.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // ADR-040 §5 — activation is observed, never self-reported
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §5: admission requires all five observed agreements", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      await t.service.commitCutover(
        envelope(),
        authority(),
      );
      // Still verifying — not active, so no admission regardless of agreement.
      assert.equal(await t.service.mayAdmitWork("stf_1", authority()), false);

      await t.service.apply({ ...envelope(), command: { kind: "verified" } }, authority());
      assert.equal(await t.service.mayAdmitWork("stf_1", authority()), true);

      // Negate any single agreement and admission stops.
      for (const field of [
        "committedStaffingState",
        "contextReceipt",
        "grants",
        "attemptLease",
        "workflowBinding",
      ]) {
        t.activation.set({ [field]: false });
        assert.equal(
          await t.service.mayAdmitWork("stf_1", authority()),
          false,
          `admission survived a missing ${field}`,
        );
        t.activation.set({ [field]: true });
      }
    } finally {
      t.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // P3-34 F1 — cutover authority comes from committed state, not the caller
  // ---------------------------------------------------------------------------

  await assertContractCase("ADR-040 §2: a cutover caller cannot name the attempt to revoke", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      // The command carries only the transition and an idempotency key. Even a caller that
      // tries to smuggle a different attempt cannot reach revokeGrants with it, because
      // commitCutover reads the binding from the aggregate.
      await t.service.commitCutover(
        { ...envelope(), predecessorAttemptId: "att-someone-else" },
        authority(),
      );
      assert.ok(t.grants.wasRevoked("att-pred"), "revoked the bound predecessor");
      assert.ok(
        !t.grants.wasRevoked("att-someone-else"),
        "an unrelated attempt was revoked from a command field",
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-041 §5: a cutover caller cannot widen the granted role", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      const result = await t.service.commitCutover(
        { ...envelope(), targetRoleVersion: "role@admin" },
        authority(),
      );
      assert.ok(result.ok);
      const issued = t.grants.grantsFor(result.model.successorAttemptId);
      // The role approved at proposal time, not the one this call asked for.
      assert.equal(issued.roleVersion, "role@2");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-001: a stale cutover cannot report success", async () => {
    const t = fresh();
    try {
      await toApplying(t.service);
      withStolenVersion(t);

      const result = await t.service.commitCutover(envelope(), authority());
      assert.ok(!result.ok, "a lost version race reported success");
      assert.equal(result.rejection, "versionConflict");

      // Nothing external happened: no cutover recorded, no revoke, no successor grant.
      const model = await loadModel(t.events);
      assert.equal(model.state, "applying");
      assert.equal(model.successorAttemptId, undefined);
      assert.equal(model.grantSwap, undefined);
      assert.ok(!t.grants.wasRevoked("att-pred"));
      assert.equal(t.grants.successorCount, 0, "grants were issued despite a failed append");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-001: a stale non-cutover command also fails rather than reporting success", async () => {
    const t = fresh();
    try {
      await t.service.propose({ ...envelope(), proposal }, authority());
      withStolenVersion(t);
      const result = await t.service.apply(
        { ...envelope(), command: { kind: "evaluate" } },
        authority(),
      );
      assert.ok(!result.ok);
      assert.equal(result.rejection, "versionConflict");
      assert.equal((await loadModel(t.events)).state, "proposed", "state advanced anyway");
    } finally {
      t.cleanup();
    }
  });
}
