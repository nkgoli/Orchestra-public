/** Persist a migration checkpoint while holding the journal lock, then terminate this fixture process. */

import { FileUpgradeJournal } from "../../../../dist/infrastructure/sidecar-upgrade/index.js";

const root = process.argv[2];
if (root === undefined) process.exit(2);

const operationId = "upgrade-kill-worker-0001";
const journal = new FileUpgradeJournal(root);
await journal.exclusive(operationId, async () => {
  await journal.save({
    operationId,
    oldGeneration: 1,
    targetGeneration: 2,
    targetServiceVersion: "2.0.0",
    targetSchemaVersion: 2,
    checkpoint: "migrationStarted",
    backup: {
      backupRef: "backup:kill-worker",
      manifestDigest: `sha256:${"b".repeat(64)}`,
    },
  });
  process.kill(process.pid, "SIGKILL");
});
