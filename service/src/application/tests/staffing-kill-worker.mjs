// Child process for the ADR-040 §4 crash battery.
//
// The kill is deterministic rather than raced: the grant port SIGKILLs this process at an
// exact point in the cutover. SIGKILL is uncatchable, so no finally block, no flush, and
// no destructor runs — this is the same abrupt death the parent would deliver, but landed
// on the byte we care about instead of wherever the scheduler happened to be.
//
// KILL_POINT:
//   beforeMaterialize — dies after the atomic cutover commit, before external projection
//   midMaterialize    — dies after projecting revocation, before projecting new grants
//   none        — completes (used for the recovery leg)
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { StaffingService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";

const dbPath = process.env.DB_PATH;
const grantFile = process.env.GRANT_FILE;
const ackFile = process.env.ACK_FILE;
const killPoint = process.env.KILL_POINT ?? "none";

const die = () => process.kill(process.pid, "SIGKILL");

const readLedger = () =>

  existsSync(grantFile) ? JSON.parse(readFileSync(grantFile, "utf8")) : { revoked: [], issued: {} };

const writeLedger = (ledger) => writeFileSync(grantFile, JSON.stringify(ledger));

/**
 * Grants persisted to a file so the "exactly one successor ever granted" claim survives
 * process death — an in-memory fake would forget the very fact under test.
 */
const grants = {
  /** Project predecessor revocation and trigger either configured kill point. */
  async revokeGrants({ attemptId }) {
    if (killPoint === "beforeMaterialize") die();
    const ledger = readLedger();
    if (!ledger.revoked.includes(attemptId)) ledger.revoked.push(attemptId);
    writeLedger(ledger);
    if (killPoint === "midMaterialize") die();
  },
  /** Idempotently project the deterministic successor grant. */
  async issueGrants({ successorAttemptId, targetRoleVersion }) {
    const ledger = readLedger();
    const existing = ledger.issued[successorAttemptId];
    if (existing !== undefined) return existing;
    const issued = {
      grantIds: [`${successorAttemptId}:grant:1`],
      roleVersion: targetRoleVersion,
      issuedAt: "2026-07-25T00:00:00.000Z",
    };
    ledger.issued[successorAttemptId] = issued;
    writeLedger(ledger);
    return issued;
  },
};

const activation = {
  /** Report complete agreement for the recovery leg. */
  async observeAgreement() {
    return {
      committedStaffingState: true,
      contextReceipt: true,
      grants: true,
      attemptLease: true,
      workflowBinding: true,
    };
  },
};

const events = new SqliteEventStore({ dbPath });
let n = Number(process.env.ID_BASE ?? "0");
const service = new StaffingService({
  events,
  grants,
  activation,
  clock: { now: () => "2026-07-25T00:00:00.000Z" },
  eventIds: { nextId: () => `evt_${(n += 1)}` },
});

const authority = {
  tenantId: "t1",
  projectId: "p1",
  actor: { kind: "user", id: "human:alex" },
  correlationId: "c",
  classification: ["internal"],
};

const ack = (what) => appendFileSync(ackFile, what + "\n");

// Each step carries a fixed idempotency key, so the recovery leg replays the identical
// commands and must deduplicate rather than fork the aggregate.
const step = async (key, command) => {
  const result = await service.apply(
    { idempotencyKey: key, idempotencyFingerprint: key, transitionId: "stf_1", command },
    authority,
  );
  if (result.ok) ack(key);
  return result;
};

if (process.env.SEED === "1") {
  await service.propose(
    {
      idempotencyKey: "propose",
      idempotencyFingerprint: "propose",
      transitionId: "stf_1",
      proposal: {
        transitionId: "stf_1",
        scopeId: "scope-1",
        requestedBy: "human:alex",
        sourceRoleVersion: "role@1",
        predecessorAttemptId: "att-pred",
        targetRoleVersion: "role@2",
        boundary: "checkpoint",
        idempotencyKey: "propose",
        expectedVersions: {},
      },
    },
    authority,
  );
  ack("propose");
  await step("evaluate", { kind: "evaluate" });
  await step("evaluated", { kind: "evaluated", outcome: "eligible" });
  await step("boundary", { kind: "boundaryReached" });
  await step("quiesced", { kind: "quiesced" });
}

const cutover = await service.commitCutover(
  {
    idempotencyKey: "cutover",
    idempotencyFingerprint: "cutover",
    transitionId: "stf_1",
  },
  authority,
);
// Reached only on a clean run: both kill points are inside commitCutover.
if (cutover.ok) ack("cutover");

events.close();
