// Child process for the P3-39 A4.4 crash matrix.
//
// The existing staffing-kill-worker.mjs kills inside the grant port, which reaches only the
// cutover boundary. This one kills at the *persistence* boundary of any transition: the
// event-store append is wrapped, so the process can die immediately before or immediately
// after the write that advances the aggregate. Those are the only two places a crash can
// produce a different durable outcome, so a step is fully covered by the pair.
//
// SIGKILL is uncatchable: no finally, no flush, no close. Killing at an exact byte rather
// than racing a timer is what makes the matrix reproducible.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { StaffingService } from "../../../dist/application/index.js";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";
import { drivePath } from "./staffing-transition-drive.mjs";

const dbPath = process.env["DB_PATH"];
const grantFile = process.env["GRANT_FILE"];
const ackFile = process.env["ACK_FILE"];
const killAt = process.env["KILL_AT"] ?? "none";
const pathName = process.env["PATH_NAME"] ?? "happy";

const die = () => process.kill(process.pid, "SIGKILL");

const readLedger = () =>

  existsSync(grantFile) ? JSON.parse(readFileSync(grantFile, "utf8")) : { revoked: [], issued: {} };

const writeLedger = (ledger) => writeFileSync(grantFile, JSON.stringify(ledger));

/** Grants persisted to a file so "exactly one successor" survives process death. */
const grants = {
  /** Idempotently project predecessor revocation. */
  async revokeGrants({ attemptId }) {
    const ledger = readLedger();
    if (!ledger.revoked.includes(attemptId)) ledger.revoked.push(attemptId);
    writeLedger(ledger);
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
  /** Report complete agreement for the recovery path. */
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

const store = new SqliteEventStore({ dbPath });

// The kill point. `currentStep` is set by the driver immediately before each command, so the
// wrapper knows which transition is being persisted without the service knowing anything.
let currentStep = "none";
const events = {
  /** Delegate aggregate replay to the durable SQLite store. */
  async loadAggregate(request) {
    return await store.loadAggregate(request);
  },

  /** Kill immediately before or after the selected transition append. */
  async append(request) {
    if (killAt === `${currentStep}:before`) die();
    const result = await store.append(request);
    if (killAt === `${currentStep}:after`) die();
    return result;
  },
};

let n = Number(process.env["ID_BASE"] ?? "0");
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

await drivePath(pathName, service, authority, (key) => {
  currentStep = key;
  ack(`enter:${key}`);
});

store.close();
