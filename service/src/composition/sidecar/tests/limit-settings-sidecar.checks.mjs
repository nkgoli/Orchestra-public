// ADR-327/P10LIMITS-01: the composed service reads limits.json at start, a Settings change applies at its next use, and it survives a restart.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCockpitProjection } from "@orchestra/schemas/wire";
import { parseLimitSettings } from "@orchestra/schemas/wire/limits";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify that every layer of the composed service reads the limits in force. */
export async function verifyContract() {
  await assertContractCase("ADR-327/UI-157: limits.json and Settings reach the cockpit, uploads and executors, and Settings survive a restart", { timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-limit-settings-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "limits.json"), JSON.stringify({ "// note": "slow disk", chatHistoryPage: 60, executionRequestLimit: 750, turnHours: 2, nope: 1 }), "utf8");
    const diagnostics = new FakeOperationalDiagnostics();
    let executorLimits;
    let providerRequestLimit;
    /** A composed service whose executor only records the limits it was given. */
    const start = () => startSidecar({ dataRoot: root, diagnostics, workExecutorFactory: async input => {
      executorLimits = input.limits;
      providerRequestLimit = input.providerRequestLimit;
      return {
        managerTurns: { prepare: async () => {}, decide: async () => ({ kind: "conversation", reply: "Noted." }) },
        assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`, attemptId: `attempt:${command.workItemId}`,
          executorId: "fixture", fence: 1 }),
        execute: async ({ assignment }) => ({ ...assignment, effectiveIsolation: "fake_by_design", artifactRefs: [], logArtifactRefs: [], summary: "Open." }),
      };
    } });
    let runtime = await start();
    try {
      const base = () => `http://127.0.0.1:${runtime.port}`;
      const headers = () => ({ "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" });
      const agent = id => ({ id, name: id, role: "Engineer", color: "#8f82ff", runtimeKind: "codex-cli" });
      const created = await fetch(`${base()}/projects`, { method: "POST", headers: headers(), body: JSON.stringify({ expectedVersion: 1, idempotencyKey: "project-limits",
        project: { id: "limits", name: "Limits", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
          team: { manager: agent("lead"), consultants: [agent("worker")] } } }) });
      assert.equal(created.status, 201, await created.clone().text());
      const activated = await fetch(`${base()}/projects/limits/activate`, { method: "POST", headers: { "x-orchestra-session": runtime.sessionToken } });
      assert.equal(activated.status, 200, await activated.clone().text());
      const limitsView = async () => {
        const response = await fetch(`${base()}/settings/limits`, { headers: headers() });
        assert.equal(response.status, 200, await response.clone().text());
        return parseLimitSettings(await response.json());
      };
      const cockpit = async () => {
        const response = await fetch(`${base()}/client/cockpit?projectId=limits`, { headers: headers() });
        assert.equal(response.status, 200);
        return parseCockpitProjection((await response.json()).projection);
      };
      const upload = (bytes, key) => fetch(`${base()}/projects/limits/chat-attachments`, { method: "POST", body: bytes, headers: {
        "x-orchestra-session": runtime.sessionToken, "content-type": "application/octet-stream", "x-orchestra-file-name": "notes.txt",
        "x-orchestra-idempotency-key": key } });

      // limits.json applied entry by entry; the start was logged without the file's contents.
      const initial = await limitsView();
      assert.deepEqual([initial.version, initial.file.status, initial.file.rejected], [0, "read",
        [{ key: "turnHours", code: "LIMIT_SET_IN_SETTINGS" }, { key: "nope", code: "LIMIT_UNKNOWN" }]]);
      assert.deepEqual(initial.limits.find(({ key }) => key === "chatHistoryPage")?.value, 60);
      assert.deepEqual(initial.limits.find(({ key }) => key === "turnHours")?.value, 24);
      const logged = diagnostics.records.find(record => record.code === "LIMITS_FILE_READ");
      assert.deepEqual([logged?.severity, logged?.counters], ["warning", { applied: 2, unknown: 1, setInSettings: 1, invalidValue: 0 }]);
      assert.equal(await providerRequestLimit(), 750, "ADR-334: file request default reaches actual executor context");
      assert.equal(executorLimits.value("executionRequestsPerMinute"), 60);
      assert.doesNotMatch(JSON.stringify(diagnostics.records), /slow disk|chatHistoryPage/u, "the log holds counts, not the file");
      const before = await cockpit();
      assert.deepEqual([before.attachmentsPerMessage, before.attachmentMaxBytes], [10, 30 * 1_048_576]);
      assert.equal((await upload(new Uint8Array(3 * 1_048_576).fill(65), "upload-before")).status, 201);

      // A Settings change applies from its next use: the message box, uploads and the executors' limits.
      const saved = await fetch(`${base()}/settings/limits`, { method: "PUT", headers: { ...headers(), "idempotency-key": "limits-change-1" },
        body: JSON.stringify({ expectedVersion: 0, idempotencyKey: "limits-change-1", values: { attachmentsPerMessage: 3, attachmentMegabytes: 2, parallelSubagents: 2, executionRequestsPerMinute: 90 } }) });
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.equal(parseLimitSettings(await saved.json()).version, 1);
      const after = await cockpit();
      assert.deepEqual([after.attachmentsPerMessage, after.attachmentMaxBytes], [3, 2 * 1_048_576]);
      // The upload route reports every refusal as an invalid request; the sizes show which rule applied.
      assert.equal((await upload(new Uint8Array(3 * 1_048_576).fill(66), "upload-after")).status, 400, "larger than the new limit");
      assert.equal((await upload(new Uint8Array(1_048_576).fill(67), "upload-small")).status, 201, "within the new limit");
      assert.equal(executorLimits.value("parallelSubagents"), 2, "executors read the value in force");
      assert.equal(executorLimits.value("chatHistoryPage"), 60);
      assert.equal(executorLimits.value("executionRequestsPerMinute"), 90, "Settings immediately supplies the next execution's rate");
      const requestsSaved = await fetch(`${base()}/settings/token-budget`, { method: "PUT", headers: { ...headers(), "idempotency-key": "request-change-1" },
        body: JSON.stringify({ expectedVersion: 0, idempotencyKey: "request-change-1", taskTokenLimit: 10_000_000, executionRequestLimit: 500 }) });
      assert.equal(requestsSaved.status, 200, await requestsSaved.clone().text());
      assert.equal(await providerRequestLimit(), 500, "Settings replaces the file default immediately for the next execution");

      // Settings are durable; limits.json is read again at start.
      await runtime.close();
      runtime = await start();
      const restarted = await limitsView();
      assert.equal(restarted.version, 1);
      assert.deepEqual(restarted.limits.filter(({ changed }) => changed).map(({ key, value }) => [key, value]).sort(),
        [["attachmentMegabytes", 2], ["attachmentsPerMessage", 3], ["chatHistoryPage", 60], ["executionRequestLimit", 750], ["executionRequestsPerMinute", 90], ["parallelSubagents", 2]]);
      assert.equal(executorLimits.value("attachmentsPerMessage"), 3);
      assert.equal(await providerRequestLimit(), 500, "the saved human request choice survives restart");
      assert.equal(executorLimits.value("executionRequestsPerMinute"), 90);
    } finally {
      await runtime.close();
    }
  });
}
