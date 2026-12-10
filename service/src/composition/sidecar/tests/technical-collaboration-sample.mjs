// Builds the reusable technical collaboration sample used by sidecar contracts.
import assert from "node:assert/strict";

/** Integration fixture (not a testkit fake): real sidecar, Jira, auth, HTTP and events;
 * scripted provider execution. No external account, model or user workspace. */
export function technicalCollaborationSample({ escalate = false } = {}) {
  const sessions = new Map();
  const observations = { starts: 0, questions: 0, answers: 0, acknowledgements: 0, escalations: 0, managerRelays: 0, leadSawEscalation: false, errors: [] };
  let releasePeers;
  const peersReady = new Promise((resolve) => { releasePeers = resolve; });
  let releaseAnswer;
  let answerGate = Promise.resolve();
  const controls = {
    observations,

    // Pauses the answering consultant to expose the pending exchange.
    holdAnswer() { answerGate = new Promise((resolve) => { releaseAnswer = resolve; }); },

    // Releases a previously paused answer path.
    releaseAnswer() { releaseAnswer?.(); },
    factory: async ({ agentBridge, agentBridgeEndpoint, loadProject }) => ({
      managerTurns: {
        // Authors the two-participant collaboration contract for a human message.
        async decide(input) {
        if (input.projectContext.technicalCollaboration?.items?.some((item) => item.status === "escalated")) observations.leadSawEscalation = true;
        if (input.trigger !== "humanMessage") return { kind: "conversation", reply: "The sample Task update is recorded." };
        const project = await loadProject(input.projectId);
        const agents = project.team.consultants.slice(0, 2);
        assert.equal(agents.length, 2, "Sample needs two explicitly configured implementers");
        const deliberation = { sessionId: "sample-pagination", topic: "Clarify the existing pagination API",
          participantAgentIds: agents.map((agent) => agent.id), maxContributionsPerParticipant: 3,
          maxContributionBytes: 1024, technicalCollaboration: true };
        return { kind: "projectWork", intent: "Assign the bounded sample contract Tasks.",
          reply: "The API and frontend Tasks can clarify the pagination contract directly.",
          requirements: { desiredOutcome: "Use nextCursor consistently.", requirements: [{ clientRef: "cursor",
            text: "The frontend uses nextCursor, a string or null, without interpreting its contents.", priority: "P1", priorityRationale: "Contract accuracy." }], assumptions: [], openQuestions: [] },
          iteration: { title: "Technical collaboration sample", description: "Deterministic API/frontend contract check." },
          features: agents.map((agent, index) => ({ clientRef: `scope-${index}`, kind: "investigation",
            action: "work", artifactPolicy: "evidenceOnly", title: index ? "Confirm the frontend cursor" : "Explain the API cursor",
            description: "Clarify the existing nextCursor contract, without changing requirements or ownership.",
            agentId: agent.id, acceptanceCriteria: ["Use nextCursor as an opaque string or null."], requirementRefs: ["cursor"],
            evidenceRequirements: ["Record the typed exchange and exact contract answer."], stopCondition: "Submit after the answer is acknowledged.", deliberation })),
        };
        },
      },

      // Issues deterministic assignment identities for both participants.
      async assign(input) { return { agentId: input.targetAgentId, lineageId: `lineage:${input.targetAgentId}`,
        attemptId: `attempt:${input.workItemId}`, executorId: "executor:controlled-sample", fence: 1 }; },

      // Drives one participant through ask, answer, acknowledge, or escalation.
      async execute(input) {
        observations.starts++;
        const { assignment, taskContext } = input;
        const session = await agentBridge.provision({ task: taskContext,
          resolved: { objective: taskContext.outcomeRef, requirements: taskContext.requirementRefs,
            acceptanceCriteria: taskContext.acceptanceCriteriaRefs, decisionsAndSources: taskContext.decisionAndSourceRefs },
          agentId: assignment.agentId, attemptId: assignment.attemptId, executorId: assignment.executorId });
        const headers = { authorization: `Bearer ${session.bearerToken}`, "content-type": "application/json" };

        const call = async (operation, body = {}) => {
          const response = await fetch(new URL(`/agent/v1/technical-collaboration/${operation}`, agentBridgeEndpoint()), {
            method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
          });
          assert.ok(response.ok, `Sample ${operation}: ${response.status} ${await response.clone().text()}`);
          return response.json();
        };
        sessions.set(assignment.agentId, { call });
        if (sessions.size === 2) releasePeers();
        try {
          await peersReady;
          const participants = taskContext.executionContract.deliberation.participantAgentIds;
          const isFrontend = participants[1] === assignment.agentId;
          if (isFrontend) {
            const question = await call("ask", { toAgentId: participants[0], sequence: 1,
              question: "Which field contains the next cursor, and how is the last page represented?", idempotencyKey: "sample-question" });
            observations.questions++;
            const answer = await until(async () => (await call("inbox")).items.find((item) => item.id === question.id && (item.answer || item.status === "escalated")));
            if (!escalate) {
              assert.equal(answer.answer, "nextCursor is an opaque string or null; null means the last page.");
              observations.answers++;
              await call("acknowledge", { id: question.id, idempotencyKey: "sample-ack" });
              observations.acknowledgements++;
            }
          } else {
            const question = await until(async () => (await call("inbox")).items.find((item) => item.status === "pending"));
            await answerGate;
            if (escalate) {
              await call("escalate", { id: question.id, reason: "disagreement", idempotencyKey: "sample-escalate" });
              observations.escalations++;
            } else {
              await call("answer", { id: question.id,
                answer: "nextCursor is an opaque string or null; null means the last page.", idempotencyKey: "sample-answer" });
              await until(async () => observations.acknowledgements > 0);
            }
          }
          if (!escalate) {
          const submitted = await fetch(new URL("/agent/v1/updates", agentBridgeEndpoint()), {
            method: "POST", headers, body: JSON.stringify({ kind: "submission",
              summary: "The nextCursor contract was clarified directly and acknowledged.", idempotencyKey: `${assignment.attemptId}:complete`,
              artifactRefs: [], checkRefs: [], evidenceRefs: [] }),
          });
          assert.equal(submitted.status, 202, await submitted.clone().text());
          }
        } catch (error) { observations.errors.push(error.message); throw error; }
        finally { agentBridge.revoke(assignment.attemptId); }
        return { ...assignment, ...(escalate ? { disposition: "question" } : {}), effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
          actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`, contentHash: `sha256:${"4".repeat(64)}`,
          artifactRefs: [], logArtifactRefs: [], summary: "Contract checked against the deterministic oracle." };
      },
    }),
  };
  return controls;
}

// Polls the deterministic fixture until its peer publishes the expected state.
async function until(read) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) { const value = await read(); if (value) return value; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("SAMPLE_DEADLINE_EXCEEDED");
}

// Creates and staffs the reusable project through the public sidecar API.
export async function createTechnicalSampleProject(runtime) {
  const headers = { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" };
  const base = `http://127.0.0.1:${runtime.port}`;
  const projectId = "technical-collaboration-sample";
  const created = await fetch(`${base}/projects`, { method: "POST", headers,
    body: JSON.stringify({ project: { id: projectId, name: "API + Frontend · Collaboration Sample", organization: "Local",
      environment: "Development", dataClassification: "local", definitionSchemaVersion: 1 },
      expectedVersion: 1, idempotencyKey: "create-technical-sample" }) });
  assert.equal(created.status, 201, await created.clone().text());

  const member = (id, name, role) => ({ id, name, role, color: "#7ea8ee", runtimeKind: "codex-cli" });
  const team = { manager: member("lead", "Product Lead", "Product Manager"),
    consultants: [member("api", "API Engineer", "Engineer"), member("web", "Frontend Engineer", "Engineer")] };
  const updated = await fetch(`${base}/projects/${projectId}/team`, { method: "PUT", headers,
    body: JSON.stringify({ team, expectedProjectRevision: 1, expectedVersion: 2, idempotencyKey: "configure-technical-sample" }) });
  assert.equal(updated.status, 200, await updated.clone().text());
  return { projectId, base, headers };
}
