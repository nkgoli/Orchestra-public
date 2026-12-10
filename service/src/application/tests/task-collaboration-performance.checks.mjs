/** SQLite collaboration bounds checks across two to sixteen synthetic participants. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { TaskCollaborationService } from "../../../dist/application/task-collaboration-service.js";
import { projectTechnicalCollaboration } from "../../../dist/application/technical-collaboration-projection.js";
import { SqliteEventStore } from "../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify fixed inbox/projection limits, approximate local latency and storage growth using maximum-sized fixture questions. */
export async function verifyContract() {
  await assertContractCase("PM-131: real SQLite inboxes stay bounded at 2, 3, 5 and 16 concurrent participants", async (t) => {
    for (const participants of [2, 3, 5, 16]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-technical-perf-"));
      const path = join(root, "events.sqlite");
      const events = new SqliteEventStore({ dbPath: path }); let eventId = 0;
      try {
        const contract = { sessionId: "benchmark", topic: "Existing API contract", participantAgentIds: Array.from({ length: participants }, (_, i) => `agent:${i}`),
          maxContributionsPerParticipant: 8, maxContributionBytes: 4096, technicalCollaboration: true };

        /** Build the current Task-attempt coordinate for one participant. */
        const endpoint = (i) => ({ agentId: `agent:${i}`, workItemId: `task:${i}`, attemptId: `attempt:${i}`, assignmentGeneration: 1 });

        /** Bind one participant endpoint to the shared technical-collaboration contract. */
        const scope = (i) => ({ tenantId: "tenant:1", projectId: "project:1", contract, endpoint: endpoint(i) });
        const dependencies = { events, now: () => "2026-09-04T00:00:00Z", nextId: () => `event:${++eventId}`, digest: (s) => createHash("sha256").update(s).digest("hex") };
        const service = new TaskCollaborationService(dependencies);
        for (let i = 0; i < participants; i++) for (let sequence = 1; sequence <= 8; sequence++) {
          await service.ask(scope(i), { to: endpoint((i + 1) % participants), sequence, question: "Q".repeat(4096), idempotencyKey: `q:${sequence}` });
        }
        const times = [];
        for (let i = 0; i < 20; i++) {
          const start = performance.now(); const inbox = await service.inbox(scope(0)); times.push(performance.now() - start);
          assert.equal(inbox.items.length, 16);
          assert.ok(Buffer.byteLength(JSON.stringify(inbox)) < 90_000);
        }
        times.sort((a, b) => a - b);
        const page = await events.readProjectFeed({ tenantId: "tenant:1", projectId: "project:1", limit: 1000 });
        const projection = projectTechnicalCollaboration(page.events, dependencies.now());
        assert.equal(projection.items.length, Math.min(32, participants * 8));
        assert.equal(projection.total, participants * 8);
        assert.ok(times.at(-1) < 1000, "A bounded inbox must not block for a second");
        await events.close();

        const diskBytes = (await stat(path)).size;
        t.diagnostic(JSON.stringify({ participants, questions: participants * 8, inboxItems: 16,
          medianMs: +times[10].toFixed(2), p95Ms: +times[18].toFixed(2), diskBytes }));
        assert.ok(diskBytes < participants * 160_000, "Storage grows with questions, not total conversation history");
      } finally { await events.close(); await rm(root, { recursive: true, force: true }); }
    }
  });
}
