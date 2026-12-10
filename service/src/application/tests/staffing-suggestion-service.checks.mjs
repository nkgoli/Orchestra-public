// Verifies staffing suggestion identity, rate limits, and human-only resolution.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaffingSuggestionService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run suggestion persistence and authority contracts against SQLite. */
export async function verifyContract() {
  // P3-33 fixes for the P3-34 review — suggestion identity and rate limits are authoritative
  // (STAFF-102, ADR-040 §2).

  /** Hash idempotency and content identities for the fixture. */
  const digest = (value) => createHash("sha256").update(value).digest("hex");

  /** Build the authenticated caller authority used by a suggestion command. */
  const authority = (overrides = {}) => ({
    tenantId: "tenant-1",
    projectId: "project-1",
    actorId: "agent-a",
    actorKind: "agent",
    correlationId: "c-1",
    classification: ["internal"],
    ...overrides,
  });

  /** Build the project policy governing suggestion availability and quotas. */
  const policy = (overrides = {}) => ({
    enabled: true,
    maxPerAgentPerWindow: 3,
    maxPerWorkItemPerWindow: 5,
    windowMinutes: 60,
    ...overrides,
  });

  /** Create an isolated SQLite service with controllable time. */
  function fixture(policyOverrides = {}) {
    const directory = mkdtempSync(join(tmpdir(), "suggestions-"));
    const events = new SqliteEventStore({ dbPath: join(directory, "events.db") });
    let sequence = 0;
    let minutes = 0;
    const clock = {
      now: () =>
        new Date(Date.parse("2026-07-25T12:00:00.000Z") + minutes * 60_000).toISOString(),
    };
    const service = new StaffingSuggestionService({
      events,
      clock,
      eventIds: { nextId: () => `event-${(sequence += 1)}` },
      digest,
      policyFor: async () => policy(policyOverrides),
    });
    return {
      service,
      events,
      advanceMinutes: (n) => {
        minutes += n;
      },

      /** Close the database before removing the temporary fixture directory. */
      cleanup() {
        events.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  /** Create the canonical agent-authored suggestion command. */
  const command = (overrides = {}) => ({
    scopeId: "scope-1",
    affectedWorkItemId: "wi-1",
    suggestedRoleVersion: "reviewer@2",
    reason: "Blocked on tax calculation; suggest adding a reviewer.",
    idempotencyKey: "sug-1",
    ...overrides,
  });

  // ---------------------------------------------------------------------------
  // Assign and Dismiss are idempotent human commands
  // ---------------------------------------------------------------------------

  /** Return the human authority permitted to resolve a suggestion. */
  const human = () => authority({ actorId: "human:alex", actorKind: "human" });

  // ---------------------------------------------------------------------------
  // Identity comes from authentication
  // ---------------------------------------------------------------------------

  await assertContractCase("STAFF-102: the emitting agent is the authenticated subject, not a command field", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(
        // A command claiming to be someone else. The field has nowhere to go.
        { ...command(), emittedByAgentId: "agent-impersonated" },
        authority({ actorId: "agent-real" }),
      );
      assert.equal(suggestion.emittedByAgentId, "agent-real");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: the persisted suggestion carries no assignee field", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(
        { ...command(), assigneeId: "agent-a" },
        authority(),
      );
      assert.ok(!("assigneeId" in suggestion));
      assert.equal(suggestion.suggestedRoleVersion, "reviewer@2");
    } finally {
      t.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // Rate limits are enforced against persisted state
  // ---------------------------------------------------------------------------

  await assertContractCase("STAFF-102: the per-agent limit counts persisted suggestions, not supplied ones", async () => {
    const t = fixture();
    try {
      for (let i = 0; i < 3; i += 1) {
        await t.service.emit(
          command({ idempotencyKey: `sug-${i}`, affectedWorkItemId: `wi-${i}` }),
          authority(),
        );
      }
      await assert.rejects(
        () => t.service.emit(command({ idempotencyKey: "sug-4", affectedWorkItemId: "wi-9" }), authority()),
        /rateLimitedPerAgent/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("14.2: retrying the limit-reaching Emit returns the original after time advances", async () => {
    const t = fixture({ maxPerAgentPerWindow: 1 });
    try {
      const original = await t.service.emit(command(), authority());
      t.advanceMinutes(30);
      const repeated = await t.service.emit(command(), authority());
      assert.deepEqual(repeated, original);
      const stored = await t.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "staffing_suggestions",
        aggregateId: "project-1",
      });
      assert.equal(stored.length, 1);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("14.2: reusing an Emit key with changed meaning conflicts", async () => {
    const t = fixture();
    try {
      await t.service.emit(command(), authority());
      await assert.rejects(
        () => t.service.emit(command({ reason: "different" }), authority()),
        /idempotencyConflict/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: the per-work-item limit holds across different agents", async () => {
    const t = fixture({ maxPerAgentPerWindow: 10, maxPerWorkItemPerWindow: 2 });
    try {
      await t.service.emit(command({ idempotencyKey: "a" }), authority({ actorId: "agent-a" }));
      await t.service.emit(command({ idempotencyKey: "b" }), authority({ actorId: "agent-b" }));
      // A third agent converging on the same item is what the per-item cap exists for.
      await assert.rejects(
        () => t.service.emit(command({ idempotencyKey: "c" }), authority({ actorId: "agent-c" })),
        /rateLimitedPerWorkItem/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: the window rolls forward, so a limit is not permanent", async () => {
    const t = fixture();
    try {
      for (let i = 0; i < 3; i += 1) {
        await t.service.emit(command({ idempotencyKey: `s${i}`, affectedWorkItemId: `w${i}` }), authority());
      }
      await assert.rejects(
        () => t.service.emit(command({ idempotencyKey: "s4" }), authority()),
        /rateLimitedPerAgent/,
      );
      t.advanceMinutes(61);
      const later = await t.service.emit(
        command({ idempotencyKey: "s5", affectedWorkItemId: "w5" }),
        authority(),
      );
      assert.equal(later.state, "open");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: a concurrent emitter loses the version race rather than slipping through", async () => {
    const t = fixture({ maxPerAgentPerWindow: 1 });
    try {
      // Both requests observe the same state; only one may commit.
      const first = t.service.emit(command({ idempotencyKey: "race-1" }), authority());
      const second = t.service.emit(command({ idempotencyKey: "race-2" }), authority());
      const results = await Promise.allSettled([first, second]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      assert.equal(fulfilled.length, 1, "both concurrent emissions committed");
      // And the loser failed loudly.
      const rejected = results.find((r) => r.status === "rejected");
      assert.match(String(rejected.reason), /versionConflict|rateLimitedPerAgent/);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: the feature is off unless a project turned it on", async () => {
    const t = fixture({ enabled: false });
    try {
      await assert.rejects(() => t.service.emit(command(), authority()), /featureDisabled/);
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("ADR-040 §2: Assign is human-only and yields a prefill, never a command", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(command(), authority());

      await assert.rejects(
        () => t.service.assign({ suggestionId: suggestion.suggestionId, idempotencyKey: "a1" }, authority()),
        /notAuthorized/,
        "an agent assigned its own suggestion",
      );

      const { suggestion: assigned, prefill } = await t.service.assign(
        { suggestionId: suggestion.suggestionId, idempotencyKey: "a1" },
        human(),
      );
      assert.equal(assigned.state, "assigned");
      assert.equal(prefill.suggestedRoleVersion, "reviewer@2");
      for (const field of ["transitionId", "requestedBy", "idempotencyKey", "boundary"]) {
        assert.ok(!(field in prefill), `prefill leaked the command field ${field}`);
      }
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("14.2: replaying Assign with the same key adds no second event", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(command(), authority());
      const key = "assign-once";
      await t.service.assign({ suggestionId: suggestion.suggestionId, idempotencyKey: key }, human());
      const again = await t.service.assign(
        { suggestionId: suggestion.suggestionId, idempotencyKey: key },
        human(),
      );
      assert.equal(again.suggestion.state, "assigned");

      const stored = await t.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "staffing_suggestions",
        aggregateId: "project-1",
      });
      assert.equal(stored.length, 2, "the retry appended a second assignment");
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: a suggestion is acted on once; Dismiss cannot undo an Assign", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(command(), authority());
      await t.service.assign({ suggestionId: suggestion.suggestionId, idempotencyKey: "a" }, human());
      await assert.rejects(
        () => t.service.dismiss({ suggestionId: suggestion.suggestionId, idempotencyKey: "d" }, human()),
        /notOpen/,
      );
    } finally {
      t.cleanup();
    }
  });

  await assertContractCase("STAFF-102: dismissed suggestions leave the attention queue but stay recorded", async () => {
    const t = fixture();
    try {
      const suggestion = await t.service.emit(command(), authority());
      await t.service.dismiss({ suggestionId: suggestion.suggestionId, idempotencyKey: "d" }, human());
      assert.deepEqual(await t.service.open(human()), []);

      const stored = await t.events.loadAggregate({
        tenantId: "tenant-1",
        aggregateType: "staffing_suggestions",
        aggregateId: "project-1",
      });
      assert.deepEqual(
        stored.map((e) => e.payload.transition),
        ["emitted", "dismissed"],
      );
      // Who suggested what, and why, survives the decline.
      assert.equal(stored[1].payload.suggestion.reason, command().reason);
    } finally {
      t.cleanup();
    }
  });
}
