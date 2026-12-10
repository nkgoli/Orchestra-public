// Verifies a multi-agent chatroom journey through the composed sidecar.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { createTechnicalSampleProject, technicalCollaborationSample } from "./technical-collaboration-sample.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await assertContractCase("PM-132/UI-167: real sidecar persists and settles a public exchange without Manager bookkeeping or waking peers", { timeout: 30_000 }, async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-chatroom-sample-"));
    const observations = { starts: 0, leadTurns: 0, reports: 0, errors: [] };
    let releaseOpenings, releaseLead, rejectLead, releaseFirstSubmission;
    const openingsReady = new Promise((resolve) => { releaseOpenings = resolve; });
    const leadSawDiscussion = new Promise((resolve, reject) => { releaseLead = resolve; rejectLead = reject; });
    const openings = new Map();
    const firstSubmitted = new Promise((resolve) => { releaseFirstSubmission = resolve; });
    let runtime;
    try {
      runtime = await startSidecar({ dataRoot, workExecutorFactory: async (dependencies) => {
        const base = await technicalCollaborationSample().factory(dependencies);
        return { ...base,
          managerTurns: {
            // Rewrites the sample's human-message decision into a bounded chatroom contract.
            async decide(input) {
            if (input.trigger === "humanMessage") {
              const decision = await base.managerTurns.decide(input);
              const contract = { ...decision.features[0].deliberation, technicalCollaboration: false,
                chatroom: { roomId: "cursor-room", round: 1,
                  mode: "debate", participantBriefs: decision.features.map((feature, index) => ({ agentId: feature.agentId,
                    brief: index ? "Challenge expiry behavior." : "Explain opaque cursor benefits." })),
                  deadline: new Date(Date.parse(input.projectContext.chatroomObservedAt) + 600_000).toISOString() } };
              return { ...decision, features: decision.features.map((feature) => ({ ...feature, deliberation: contract })) };
            }
            observations.leadTurns++;
            const reports = input.projectContext.materialUpdates.filter((update) => update.kind === "submission");
            if (reports.length !== 2) {
              const error = new Error("CHATROOM_LEAD_WOKE_BEFORE_DURABLE_GROUP"); rejectLead(error); throw error;
            }
            const room = input.projectContext.chatrooms?.[0]?.rounds?.[0];
            if (room?.contributions?.length === 4 && room.participants.every((person) => person.completionEligible)) {
              releaseLead(room);
            }
            return { kind: "conversation", reply: "The public discussion supports opaque cursors. Remaining uncertainty: server expiry." };
          } },

          // Runs one participant through the real bridge and public-room endpoints.
          async execute(input) {
            observations.starts++;
            const { assignment, taskContext } = input;
            const session = await dependencies.agentBridge.provision({ task: taskContext,
              resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
                acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
              agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });

            const call = async (path, body) => {
              const response = await fetch(new URL("/agent/v1/" + path, dependencies.agentBridgeEndpoint()), {
                method: "POST", headers: { authorization: "Bearer " + session.bearerToken, "content-type": "application/json" },
                body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
              });
              assert.ok(response.ok, await response.clone().text());
              return response.json();
            };
            try {
              const contract = taskContext.executionContract.deliberation;
              const opening = await call("deliberation/contributions", { sessionId: contract.sessionId,
                sequence: 1, kind: "fact", content: "The cursor can be opaque; expiry still needs consideration.",
                idempotencyKey: assignment.agentId + "-opening" });
              openings.set(assignment.agentId, opening);
              if (openings.size === 2) releaseOpenings();
              await openingsReady;
              const timeline = await call("deliberation/read", { sessionId: contract.sessionId });
              const peer = timeline.contributions.find((post) => post.writtenBy !== assignment.agentId);
              assert.ok(peer);
              const response = await call("deliberation/contributions", { sessionId: contract.sessionId,
                sequence: 2, kind: "counterclaim", content: "Opaque cursors are appropriate, but expired cursors need a declared response.",
                inReplyTo: { recordId: peer.recordId, version: peer.version }, idempotencyKey: assignment.agentId + "-reply" });
              const firstParticipant = contract.participantAgentIds[0] === assignment.agentId;
              if (!firstParticipant) await firstSubmitted;
              await call("updates", { kind: "submission", summary: "Opening and cited peer response are recorded; expiry remains uncertain.",
                idempotencyKey: assignment.agentId + "-completion", artifactRefs: [], checkRefs: [],
                evidenceRefs: [opening.recordId, response.recordId] });
              if (firstParticipant) releaseFirstSubmission();
              if (++observations.reports === 2) releaseLead();
            } catch (error) { observations.errors.push(error.message); rejectLead(error); throw error; }
            finally { dependencies.agentBridge.revoke(assignment.attemptId); }
            return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: "sha256:" + "1".repeat(64),
              actionHash: "sha256:" + "2".repeat(64), environmentFingerprint: "sha256:" + "3".repeat(64),
              contentHash: "sha256:" + "4".repeat(64), artifactRefs: [], logArtifactRefs: [], summary: "Discussion recorded." };
          },
        };
      } });
      const { base, headers, projectId } = await createTechnicalSampleProject(runtime);

      const initial = (await (await fetch(base + "/client/cockpit?projectId=" + projectId, { headers })).json()).projection;
      const posted = await fetch(base + "/phase3/channels/" + initial.selectedChannelId + "/messages", { method: "POST", headers,
        body: JSON.stringify({ projectId, expectedVersion: initial.selectedChannelVersion,
          content: "/research Discuss cursor expiry", idempotencyKey: "start-room" }) });
      assert.equal(posted.status, 202, await posted.clone().text());
      await leadSawDiscussion;
      let leadRoom;
      for (let read = 0; read < 100; read++) {
        const cockpit = await (await fetch(base + "/client/cockpit?projectId=" + projectId, { headers })).json();
        leadRoom = cockpit.projection.chatrooms?.[0]?.rounds?.[0];
        if (leadRoom?.state === "completed") break;
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(leadRoom.contributions.length, 4);
      assert.equal(leadRoom.state, "completed", "recorded owner-submission policy settles both results");
      assert.equal(observations.starts, 2);
      assert.deepEqual(observations.errors, []);
      await runtime.close();
      assert.equal(observations.leadTurns, 0, "routine settlement needs no Manager turn");
      const stored = new DatabaseSync(join(dataRoot, "orchestra.db"), { readOnly: true });
      try {
        const heads = new Map(stored.prepare("SELECT payload FROM domain_events WHERE aggregate_type = 'manager_attention' ORDER BY global_seq")
          .all().map((row) => { const snapshot = JSON.parse(row.payload).snapshot; return [snapshot.sourceId, snapshot]; }));
        const submissions = [...heads.values()].filter((entry) => entry.consultantUpdate?.kind === "submission");
        // Routine owner-policy completion need not create Manager attention.
        assert.ok(submissions.every((entry) => entry.status === "consumed"), "durable sibling attention is consumed by recorded-policy settlement");
      } finally { stored.close(); }
      const restoredSample = technicalCollaborationSample();
      let restoredRoomReportTurns = 0;
      runtime = await startSidecar({ dataRoot, workExecutorFactory: async (dependencies) => {
        const restored = await restoredSample.factory(dependencies);
        return { ...restored, managerTurns: {
          // Counts restored submission reports before delegating to the sample decision.
          async decide(input) {
          if (input.projectContext.materialUpdates.some((update) => update.kind === "submission")) restoredRoomReportTurns++;
          return restored.managerTurns.decide(input);
        } } };
      } });

      const recovered = (await (await fetch("http://127.0.0.1:" + runtime.port + "/client/cockpit?projectId=" + projectId,
        { headers: { "x-orchestra-session": runtime.sessionToken } })).json()).projection;
      assert.equal(recovered.chatrooms[0].roomId, "cursor-room");
      assert.equal(recovered.chatrooms[0].rounds[0].contributions.length, 4);
      assert.equal(recovered.chatrooms[0].followUpCommand, "Continue team room cursor-room: ");
      assert.equal(recovered.chatrooms[0].mode, "debate");
      assert.equal(restoredSample.observations.starts, 0);
      const activation = await fetch("http://127.0.0.1:" + runtime.port + "/projects/" + projectId + "/activate", {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken },
      });
      assert.equal(activation.status, 200, await activation.clone().text());
      await runtime.close(); runtime = undefined;
      assert.equal(restoredRoomReportTurns, 0, "restart does not redeliver already observed room submissions; interrupted Feature attention remains immediate");
    } finally {
      await runtime?.close();
      assert.ok(resolve(dataRoot).startsWith(resolve(tmpdir()) + sep));
      await rm(dataRoot, { recursive: true, force: true });
    }
  });
}
