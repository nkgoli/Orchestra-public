/** Run a live hosted-Manager/local-consultant qualification and verify its typed submission using committed Jira and chat state. */

import assert from "node:assert/strict";
import { join } from "node:path";

import {
  createManagedInstalledAcpAgentRuntime,
  waitForManagedAcpReadiness,
} from "../../service/dist/composition/sidecar/installed-acp-agent-runtime.js";
import { startSidecar } from "../../service/dist/composition/sidecar/runtime.js";
import { projectJira } from "../../service/dist/domain/index.js";
import {
  CodingAgentRuntimeCatalog,
  FileOperationalDiagnostics,
  ProjectTeamCodingAgentExecutor,
  SqliteEventStore,
} from "../../service/dist/infrastructure/index.js";
import {
  LOCAL_CONSULTANT_PROTOCOL_FEATURE_MARKER,
  LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER,
  observeLocalConsultantProtocol,
} from "./local-consultant-protocol-projection.mjs";

const PROJECT_ID = "local-consultant-protocol-functional";
const MANAGER_AGENT_ID = "protocol-manager";
const CONSULTANT_AGENT_ID = "protocol-consultant";

/** Runs the exact production Project Lead -> Task -> Agent Bridge path. */
export async function qualifyLocalConsultantProtocol({
  dataRoot,
  runtimeRoot,
  modelId,
  consultantRuntimeKind = "ollama-local",
  turnTimeoutMs,
  parentEnvironment,
}) {
  const diagnostics = new FileOperationalDiagnostics({
    dataRoot,
    component: "sidecar",
  });
  const runtimeParentEnvironment = {
    ...parentEnvironment,
    ORCHESTRA_DATA_ROOT: dataRoot,
  };
  const configuredManagerRuntime =
    parentEnvironment.ORCHESTRA_PROTOCOL_MANAGER_RUNTIME?.trim() ||
    "codex-cli";
  const configuredManagerModel =
    parentEnvironment.ORCHESTRA_PROTOCOL_MANAGER_MODEL?.trim() ||
    (configuredManagerRuntime === "codex-cli" ? "gpt-5.6-terra" : undefined);
  if (
    configuredManagerRuntime !== "codex-cli" &&
    configuredManagerRuntime !== "claude-code-cli"
  ) {
    throw new Error("ORCHESTRA_PROTOCOL_MANAGER_RUNTIME_INVALID");
  }
  const hostedRuntimes = new CodingAgentRuntimeCatalog();
  const hostedReadiness = await hostedRuntimes.refresh();
  let agentRuntime;
  let sidecar;
  let executor;
  let verificationEvents;
  try {
    agentRuntime = await createManagedInstalledAcpAgentRuntime({
      dataRoot,
      runtimeRoot,
      nodeExecutable:
        parentEnvironment.ORCHESTRA_ACP_NODE_EXECUTABLE ?? process.execPath,
      parentEnvironment: runtimeParentEnvironment,
      diagnostics,
      turnTimeoutMs,
    });
    const backendReadiness = await waitForManagedAcpReadiness(
      agentRuntime.readiness,
      {
        attempts: 120,
        delayMs: 250,
        requiredRuntimeKind: consultantRuntimeKind,
      },
    );
    const managerRuntimeKind = [configuredManagerRuntime].find(
      (runtimeKind) =>
        hostedRuntimes.profile(runtimeKind) !== undefined &&
        backendReadiness.some(
          (observation) =>
            observation.runtimeKind === runtimeKind &&
            observation.state === "available" &&
            observation.executionBackendId === "acp-runtime",
        ),
    );
    assert.ok(
      managerRuntimeKind,
      `one authenticated hosted Project Lead runtime must be ready: ${JSON.stringify(
        {
          managed: boundedReadiness(backendReadiness),
          cli: boundedReadiness(hostedReadiness),
        },
      )}`,
    );
    const discoveredManagerProfile = hostedRuntimes.profile(managerRuntimeKind);
    const managerProfile = configuredManagerModel === undefined
      ? discoveredManagerProfile
      : discoveredManagerProfile?.withConfiguredModel(configuredManagerModel);
    assert.ok(managerProfile, "the authenticated Project Lead profile must resolve");
    const managerModel = managerProfile.target.configuredModel === "user-configured"
      ? undefined
      : managerProfile.target.configuredModel;
    assert.ok(
      backendReadiness.some(
        ({ runtimeKind, state, executionBackendId, models }) =>
          runtimeKind === consultantRuntimeKind &&
          state === "available" &&
          executionBackendId === "acp-runtime" &&
          models?.some(
            ({ id, availability }) =>
              id === modelId && availability === "admitted",
          ),
      ),
      `the exact provisional local consultant runtime must be ready: ${JSON.stringify(
        boundedReadiness(backendReadiness),
      )}`,
    );
    const localProfile = agentRuntime
      .profile(consultantRuntimeKind)
      ?.withConfiguredModel(modelId);
    assert.ok(localProfile, "the provisional local model must be discoverable");

    sidecar = await startSidecar({
      dataRoot,
      diagnostics,
      codingAgentReadiness: agentRuntime.readiness,
      workExecutorFactory: async (context) => {
        executor = new ProjectTeamCodingAgentExecutor({
          executionRoot: join(context.dataRoot, "workspaces", "autonomous"),
          parentEnvironment: runtimeParentEnvironment,
          now: context.now,
          diagnostics,
          agentBridge: context.agentBridge,
          agentBridgeEndpoint: context.agentBridgeEndpoint,
          taskWorkingSetContinuity: context.taskWorkingSetContinuity,
          projectInputAttachments: context.projectInputAttachments,
          loadProject: context.loadProject,
          profile: (runtimeKind) =>
            runtimeKind === managerRuntimeKind
              ? managerProfile
              : runtimeKind === consultantRuntimeKind
                ? localProfile
                : undefined,
          persistentSessionFactory: agentRuntime.sessions,
          executionBackendAvailable: (backendId) =>
            backendId === undefined ||
            agentRuntime.readiness.snapshot().some(
              (observation) =>
                observation.executionBackendId === backendId &&
                observation.state === "available",
            ),
        });
        return {
          executor,
          managerTurns: executor,
          consultationExecutor: executor,
          availability: (projectId) => executor.availability(projectId),
          outputFiles: (projectId) => executor.outputFiles(projectId),
          outputRoot: (projectId) => executor.outputRoot(projectId),
          prepareOutputSubmission: (input) =>
            executor.prepareOutputSubmission(input),
          deleteProjectData: (projectId) => executor.deleteProjectData(projectId),
        };
      },
    });
    // Read committed Task state independently of the cockpit’s presentation projection.
    verificationEvents = new SqliteEventStore({
      dbPath: join(dataRoot, "orchestra.db"),
    });
    const headers = {
      "content-type": "application/json",
      "x-orchestra-session": sidecar.sessionToken,
    };
    await createProjectAndTeam({
      sidecar,
      headers,
      modelId,
      managerModel,
      managerRuntimeKind,
      consultantRuntimeKind,
    });
    await waitFor(

      async () => {
        const cockpit = await loadCockpit(sidecar, headers);
        const agents = cockpit.managerCommunication?.agents ?? [];
        const failed = agents.find(({ state }) => state === "failed");
        if (failed !== undefined) {
          throw new Error(
            `LOCAL_PROTOCOL_AGENT_NOT_READY:${boundedAgentId(failed.agentId)}:${boundedReason(failed.reasonCode)}`,
          );
        }
        return cockpit.managerCommunication?.state === "ready" &&
            agents.length === 2 &&
            agents.every(({ state }) => state === "ready")
          ? cockpit
          : undefined;
      },
      3 * 60_000,
      "LOCAL_PROTOCOL_TEAM_NOT_READY",
    );
    await postManagerInstruction(sidecar, headers);

    const completed = await waitFor(

      async () => {
        const cockpit = await loadCockpit(sidecar, headers);
        const jira = await loadProjectJira(verificationEvents);
        const observation = observeLocalConsultantProtocol({
          ...cockpit,
          jira,
        }, {
          consultantAgentId: CONSULTANT_AGENT_ID,
          managerAgentId: MANAGER_AGENT_ID,
        });
        if (observation.state === "failed") {
          throw new Error(observation.code);
        }
        if (cockpit.managerCommunication?.state === "failed") {
          throw new Error(
            `LOCAL_PROTOCOL_MANAGER_TURN_FAILED:${boundedReason(
              cockpit.managerCommunication.reasonCode,
            )}`,
          );
        }
        const consultant = cockpit.managerCommunication?.agents?.find(
          ({ agentId }) => agentId === CONSULTANT_AGENT_ID,
        );
        if (consultant?.state === "failed") {
          throw new Error(
            `LOCAL_PROTOCOL_CONSULTANT_FAILED:${boundedReason(consultant.reasonCode)}`,
          );
        }
        return observation.state === "passed"
          ? { cockpit, observation }
          : undefined;
      },
      Math.max(20 * 60_000, turnTimeoutMs + 5 * 60_000),
      "LOCAL_PROTOCOL_HANDOFF_TIMEOUT",
    );
    return {
      managerRuntimeKind,
      managerModel,
      featureId: completed.observation.feature.id,
      childTaskId: completed.observation.child.id,
      childTaskState: completed.observation.child.state,
      submissionId: completed.observation.submission.id,
      publicHandoff: true,
      managerTakeover: false,
      jiraPosition: completed.observation.jiraPosition,
    };
  } finally {
    verificationEvents?.close();
    await sidecar?.close().catch(() => undefined);
    await executor?.deleteProjectData(PROJECT_ID).catch(() => undefined);
    await agentRuntime?.close().catch(() => undefined);
  }
}

/** Project at most 4,096 committed events from the fixture database, marking a full page as truncated. */
async function loadProjectJira(events) {
  const page = await events.readProjectFeed({
    tenantId: "local",
    projectId: PROJECT_ID,
    limit: 4_096,
  });
  const jira = projectJira(projectJiraSources(page.events), {
    asOfPosition: page.nextAfter ?? "0",
    truncated: page.events.length === 4_096,
  });
  return jira;
}

/** Fold work-item transitions into the latest state while retaining the actor of the latest assignment change. */
function projectJiraSources(events) {
  const workItems = new Map();
  for (const event of events) {
    if (
      event.aggregate.type !== "workItem" ||
      event.payload.type !== "orchestra.work-item.transitioned.v1"
    ) continue;
    const candidate = event.payload.state;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("LOCAL_PROTOCOL_WORK_ITEM_INVALID");
    }
    const prior = workItems.get(event.aggregate.id);
    const assignmentChanged = typeof event.payload.action === "string" &&
      ["assign", "claim", "handover"].includes(event.payload.action);
    workItems.set(event.aggregate.id, {
      state: candidate,
      ...(assignmentChanged
        ? { assignedBy: event.actor }
        : prior?.assignedBy === undefined
          ? {}
          : { assignedBy: prior.assignedBy }),
    });
  }
  return [...workItems.values()];
}

/** Select readiness and model identity fields for acceptance failures without dumping runtime profiles. */
function boundedReadiness(observations) {
  return observations.map(
    ({ runtimeKind, executionBackendId, state, reason, models }) => ({
      runtimeKind,
      executionBackendId,
      state,
      reason,
      models: models?.map(({ id, availability }) => ({ id, availability })),
    }),
  );
}

/** Create and activate the fixture project through authenticated HTTP with the exact Manager and consultant identities. */
async function createProjectAndTeam({
  sidecar,
  headers,
  modelId,
  managerModel,
  managerRuntimeKind,
  consultantRuntimeKind,
}) {
  await expectStatus(
    fetch(`http://127.0.0.1:${sidecar.port}/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        project: {
          id: PROJECT_ID,
          name: "Local consultant protocol qualification",
          organization: "Local functional acceptance",
          environment: "Development",
          dataClassification: "local",
          definitionSchemaVersion: 1,
          team: { consultants: [] },
        },
        expectedVersion: 1,
        idempotencyKey: "local-protocol-project-create",
      }),
    }),
    201,
    "project creation",
  );
  await expectStatus(
    fetch(`http://127.0.0.1:${sidecar.port}/projects/${PROJECT_ID}/team`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        team: {
          manager: agent(
            MANAGER_AGENT_ID,
            "Protocol Manager",
            "Project Manager",
            "#f58f86",
            managerRuntimeKind,
            managerModel,
          ),
          consultants: [
            agent(
              CONSULTANT_AGENT_ID,
              "Protocol Consultant",
              "Software Engineer",
              "#f4b860",
              consultantRuntimeKind,
              modelId,
            ),
          ],
        },
        expectedProjectRevision: 1,
        expectedVersion: 2,
        idempotencyKey: "local-protocol-team",
      }),
    }),
    200,
    "team assignment",
  );
  await expectStatus(
    fetch(`http://127.0.0.1:${sidecar.port}/projects/${PROJECT_ID}/activate`, {
      method: "POST",
      headers: { "x-orchestra-session": sidecar.sessionToken },
    }),
    200,
    "project activation",
  );
}

/** Send the fixed evidence-only qualification assignment through the project’s current chat channel version. */
async function postManagerInstruction(sidecar, headers) {
  const cockpit = await loadCockpit(sidecar, headers);
  const response = await fetch(
    `http://127.0.0.1:${sidecar.port}/phase3/channels/${cockpit.selectedChannelId}/messages`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        projectId: PROJECT_ID,
        expectedVersion: cockpit.selectedChannelVersion,
        idempotencyKey: "local-protocol-manager-instruction",
        content: [
          "This is a local-consultant protocol qualification, not product development.",
          `Create one Iteration, exactly one Manager-owned Feature whose title or description includes ${LOCAL_CONSULTANT_PROTOCOL_FEATURE_MARKER}, and exactly one executable Task beneath it.`,
          `Assign that Task only to ${CONSULTANT_AGENT_ID}; do not self-assign the Task and do not take it over for recovery.`,
          "Use exact Jira work kind test, action work, artifact policy evidenceOnly, no Preview budget, and no file changes.",
          "The exact Task objective is to validate the assigned Task and notify completion through the typed Agent Bridge without creating work, changing files, publishing progress, or mutating lifecycle.",
          `Require the Task completion summary to include the exact marker ${LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER}.`,
          "Acceptance requires the Feature to remain Manager-owned, the Task to remain consultant-owned, and the typed completion submission to appear in Project Chat.",
          "You must author the executable Task yourself before the consultant runtime starts.",
        ].join(" "),
      }),
    },
  );
  if (response.status !== 202) {
    throw new Error(`LOCAL_PROTOCOL_MANAGER_MESSAGE_HTTP_${response.status}`);
  }
}

/** Describe one explicitly selected team member on the managed ACP backend. */
function agent(id, name, role, color, runtimeKind, configuredModel) {
  return {
    id,
    name,
    role,
    color,
    runtimeKind,
    executionBackendId: "acp-runtime",
    ...(configuredModel === undefined ? {} : { configuredModel }),
  };
}

/** Require the operation’s exact HTTP status and include its response body in this local acceptance failure. */
async function expectStatus(responsePromise, expected, operation) {
  const response = await responsePromise;
  if (response.status !== expected) {
    throw new Error(
      `${operation} failed with HTTP ${response.status}: ${await response.text()}`,
    );
  }
}

/** Fetch the fixture project’s current cockpit projection through the sidecar session. */
async function loadCockpit(sidecar, headers) {
  const response = await fetch(
    `http://127.0.0.1:${sidecar.port}/client/cockpit?projectId=${PROJECT_ID}`,
    { headers },
  );
  if (response.status !== 200) {
    throw new Error(`LOCAL_PROTOCOL_COCKPIT_HTTP_${response.status}`);
  }
  return (await response.json()).projection;
}

/** Poll until an observation is defined; check the deadline between observations without cancelling in-flight work. */
async function waitFor(observe, timeoutMs, timeoutCode) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await observe();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error(timeoutCode);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Retain only compact uppercase reason codes in agent-readiness errors. */
function boundedReason(value) {
  return typeof value === "string" && /^[A-Z0-9_]{1,96}$/u.test(value)
    ? value
    : "UNSPECIFIED";
}

/** Retain a bounded agent identifier or substitute the fixture’s unknown-agent label. */
function boundedAgentId(value) {
  return typeof value === "string" && /^[a-z0-9:-]{1,96}$/u.test(value)
    ? value
    : "unspecified-agent";
}
