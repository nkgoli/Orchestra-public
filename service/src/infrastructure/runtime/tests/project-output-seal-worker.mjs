/** Seal a fixture output and wait for parent termination, optionally removing the workspace output binding. */

import { join } from "node:path";
import { writeFile, rm } from "node:fs/promises";
import { LocalCodingAgentWorkspacePool } from "../../../../dist/infrastructure/index.js";

const [root, stage] = process.argv.slice(2);
const pool = new LocalCodingAgentWorkspacePool({ executionRoot: root, now: () => "2026-09-12T00:00:00.000Z" });
const lease = await pool.allocate({ projectId: "project", workItemId: "task:crash", workKind: "implementation",
  agentId: "owner", displayName: "Owner", assignedRole: "Builder", responsibility: "consultant", lineageId: "lineage",
  executorId: "executor", action: "work" });
await writeFile(join(lease.path, "output", "books.csv"), "title,author\nA,B\n");
// This is the durable runtime state from before the sealing operation.
await writeFile(join(root, "recovery-fixture.json"), JSON.stringify({ projectId: "project", workItemId: "task:crash",
  assignment: lease.assignment, workspace: lease }));
const sealed = await pool.sealOutput(lease.assignment.attemptId);
if (stage === "bindingRemoved") await rm(join(lease.path, "output"), { recursive: true, force: true });
process.on("message", () => undefined);
process.send({ stage, revision: sealed.revision });
