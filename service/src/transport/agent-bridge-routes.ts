/** Agent HTTP bridge for typed Task notifications, report/memory retrieval, retained working sets and publication. Identity comes from the bound session; side effects and terminal reports retain their application-level authority and replay fences. */
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { registerAgentTraceRoutes } from "./agent-trace-routes.js";
import { chatroomProgress, ConsultantContextReadError, consultantRelatedWork, consultantTaskContextSection, ProjectDesignImageError, projectDesignRefusal,
  type ProjectDesignAuthority } from "../application/index.js";
import { bindSceneReceipt } from "./scene-receipts.js";
import { boundedRepair, failedCheckRepair, missingReportFiles, visualPixelGap, checkSubmittedBrowser, creativeReviewGap, sceneEvidencePolicy, prepareTaskCheckpoint, taskReportInput, withTaskWorkReport } from "../application/index.js";
import { bindTaskWorkReport, browserCheckScreenshots, taskCheckpointScope, taskReportDigest, taskReportNeedsWork, taskReportPath, type TaskWorkReport } from "../domain/index.js";

import type {
  AgentBridgeService,
  CollaborationService,
  ConsultantTaskService,
  ProjectCorpusService,
  TaskWorkingSetCheckpointService,
  ManagerContextBridgeService,
} from "../application/index.js";
import {
  compileTaskWorkingSetCurrentReferences,
  compileTaskWorkingSetWorkspaceFileReferences,
} from "../application/index.js";
import type {
  AgentBridgeTaskPacket,
  AgentTaskUpdate,
  AgentTaskUpdateKind,
  DependencyOutput,
  DeliveryPreviewSupervisorPort,
  DeliveryPreviewTaskScope,
  NodeWebDeliveryPreviewDeclaration,
  OperationalDiagnosticEvent,
  OperationalDiagnosticsPort,
  ProjectGitChangeRepair,
  StaticWebDeliveryPreviewDeclaration,
} from "../ports/index.js";
import { PROJECT_GIT_CHANGES_NEED_REPAIR, projectGitChangeRepairs } from "../ports/index.js";
import {
  canonicalize,
  decideDelivery,
  engineeringSkillCatalog,
  engineeringSkillInstructions,
  isEngineeringSkill,
  parseReviewTaskReport,
  parseTaskSelfCheckReport,
  taskGitHasTarget,
} from "../domain/index.js";
import { isTaskDesignSkill, ProjectDesignError, ResearchRunError, taskDesignSkillCatalog, taskDesignSkillInstructions, type ResearchSpecification } from "../domain/index.js";
import type {
  AgentDeliberationContract,
  AgentDeliberationContributionKind,
  CorpusSourceKind,
  CanonicalValue,
  ProjectJiraProjection,
  MemoryRecordVersion,
  TaskWorkingSetPayload,
  TaskWorkingSetReference,
  TaskGitContract,
} from "../domain/index.js";

/** ADR-354: what the bridge asks of research runs; the composition records steps and reads runs under the live Task's authority. */
export interface AgentResearchBridge {
  /** Records one step by the exact live owner of a research Task and returns the agent's receipt. */
  record(input: { readonly projectId: string; readonly taskId: string; readonly agentId: string; readonly attemptId: string;
    readonly specification: ResearchSpecification; readonly step: unknown; readonly idempotencyKey: string }): Promise<object>;
  /** The research section of the Task's context, read live: part 0 is the summary, part N a journal page. */
  context(input: { readonly projectId: string; readonly taskId: string; readonly specification: ResearchSpecification;
    readonly part: number }): Promise<object>;
}

/** Register Task updates, bounded context/memory retrieval, checkpoints and preview publication under the current execution/read grant. Submission prepares evidence before recording the terminal bridge update. */
export function registerAgentBridgeRoutes(
  server: FastifyInstance,
  bridge: Pick<
    AgentBridgeService,
    | "task"
    | "executionTask"
    | "update"
    | "workingSetSession"
  > & Partial<Pick<AgentBridgeService, "contextSession" | "terminalRuntimeBinding" | "deliverSubmission">>,
  deliveryPreview?: Pick<
    DeliveryPreviewSupervisorPort,
    "observe" | "publishNodeWeb" | "publishStaticWeb"
  >,
  consultantTasks?: Pick<
    ConsultantTaskService,
    "project" | "validate" | "submit"
  > & Partial<Pick<ConsultantTaskService, "replaySubmission" | "limits">>,
  projectOutputs?: {
    prepareSubmission(input: {
      readonly projectId: string;
      readonly attemptId: string;
      readonly action?: "work" | "publishPreview" | "verifyPreview";
      readonly forPreview?: boolean;
      /** ADR-482: stage a Task's own Preview without moving the project's Preview input. */
      readonly previewScope?: "task";
      readonly reportedFiles?: readonly { readonly path: string; readonly digest: string }[];
      readonly artifactPolicy?:
        | "evidenceOnly"
        | "workspaceChanges"
        | "projectOutput";
    }): Promise<{ readonly revision: string; readonly path: string } | null>;
  },
  taskWorkingSets?: Pick<
    TaskWorkingSetCheckpointService,
    "checkpoint" | "latest"
  >,
  workingSetResources?: {
    inheritedSceneSources?(packet: AgentBridgeTaskPacket): Promise<DependencyOutput | undefined>;
    snapshot(workspaceRoot: string, packet?: AgentBridgeTaskPacket, paths?: readonly string[]): Promise<{
      readonly digest: string;
      readonly files?: readonly {
        readonly relativePath: string;
        readonly digest: string;
        readonly sizeBytes?: number;
        readonly invalidMedia?: true;
      }[];
    }>;
    digest(preimage: string): string;
  },
  projectCorpus?: Pick<ProjectCorpusService, "search" | "fetch" | "verifyRepositoryReference">,
  projectMemory?: Pick<CollaborationService, "writeAgentMemory" | "readMemory"> & Partial<Pick<CollaborationService, "readReport">> & {
    externalProvider?(correlationId: string): Promise<string | undefined>;
  },
  clock?: { readonly now: () => string },
  managerContext?: Pick<ManagerContextBridgeService, "authority">,
  projectGit?: {
    prepareSubmission(input: {
      readonly repositoryChanges?: import("../domain/index.js").TaskRepositoryChanges;
      readonly packet: AgentBridgeTaskPacket;
      readonly workspace: string;
      readonly fence: number;
      readonly git: TaskGitContract;
      readonly validate: () => Promise<void>;
    }): Promise<{ readonly candidateId: string; readonly changedPaths?: readonly string[] }>;
  },
  diagnostics?: import("../ports/index.js").DiagnosticTraceQueryPort,
  readContext?: Pick<import("../application/index.js").ProjectReadContextBridgeService, "authority">,
  operationalDiagnostics?: Pick<OperationalDiagnosticsPort, "record">,
  imageGeneration?: {
    generate(input: { readonly subjectId: string; readonly prompt: string; readonly requestKey: string;
      readonly aspectRatio?: string }): Promise<{ readonly path: string; readonly digest: string; readonly bytes: number;
        readonly mediaType: string }>;
  },
  /** ADR-315: every agent reads the project's diagrams, each with its outline in words; views are already shaped for tools. */
  diagrams?: {
    list(tenantId: string, projectId: string): Promise<readonly object[]>;
    read(tenantId: string, projectId: string, name: string, revision?: number): Promise<{ readonly diagram: object; readonly outline: string } | undefined>;
  },
  /** ADR-316: every agent lists and reads the project's artifacts by type; a subagent sees only the Inputs assigned to its Task. */
  artifacts?: Pick<import("../application/index.js").ProjectArtifactCatalog<import("../application/index.js").CollaborationAuthority>, "list" | "read">,
  /** ADR-350: keeps the screenshots that browser checks cite, so the phase review shows them after the checkout is gone. */
  browserEvidence?: {
    playtest?(projectId: string, attemptId: string, ...args: Parameters<import("../application/index.js").PlaySubmittedBrowser>):
      ReturnType<import("../application/index.js").PlaySubmittedBrowser>;
    compare?(projectId: string, attemptId: string, ...args: Parameters<import("../application/index.js").CompareBrowserFrames>):
      ReturnType<import("../application/index.js").CompareBrowserFrames>;
    keep(input: { readonly projectId: string; readonly attemptId: string; readonly workspaceRoot: string;
      readonly files: readonly { readonly path: string; readonly sha256: string }[] }): Promise<number>;
  },
  /** ADR-354: the research Task's owner records journal steps and reads its run live. */
  research?: AgentResearchBridge,
  /** ADR-360: every agent reads the project's designs, each with its outline in words. ADR-389: subagents write them too, while their Task is their own. */
  designs?: {
    /** Verify native checks against the authenticated design writer and the current saved revision. */
    bindAttemptChecks?: import("../application/index.js").ProjectDesignService["bindAttemptChecks"];
    list(tenantId: string, projectId: string): Promise<readonly object[]>;
    /** ADR-404: `screen` reads one screen's markup of an HTML design with its stylesheet; `note` says what a read left out. */
    read(tenantId: string, projectId: string, name: string, revision?: number, screen?: string):
      Promise<{ readonly design: object; readonly outline: string; readonly note?: string } | undefined>;
    /** ADR-476: the design's look as one Design Tokens 2025.10 file, with the configuration that builds the project's styles from it. */
    tokens?(tenantId: string, projectId: string, name: string, revision?: number): Promise<object | undefined>;
    /** ADR-366: a screen as an image the packaged Chromium drew, and a design view link for the agent's own browser. */
    images?: Pick<import("../application/index.js").ProjectDesignImageService, "image" | "target">;
    /** ADR-389: the whole design at the revision read; a refused document throws ProjectDesignError with where and what it takes. */
    save?(command: { readonly name: unknown; readonly expectedRevision: unknown; readonly design: unknown; readonly idempotencyKey: string },
      authority: ProjectDesignAuthority): Promise<object>;
    /** ADR-389: one screen against the revision read; ADR-404: or an HTML design's stylesheet, or both. */
    saveScreen?(command: { readonly name: unknown; readonly baseRevision: unknown; readonly screen?: unknown; readonly css?: unknown; readonly idempotencyKey: string },
      authority: ProjectDesignAuthority): Promise<object>;
    /** ADR-487: exact text edits to a screen and the stylesheet on the latest revision; ADR-488: and pictures for the screen's slots. */
    editScreen?(command: { readonly name: unknown; readonly screen?: unknown; readonly edits?: unknown; readonly cssEdits?: unknown; readonly pictures?: unknown;
      readonly idempotencyKey: string }, authority: ProjectDesignAuthority): Promise<object>;
  },
): void {
  /** Hash report/checkpoint binding inputs without placing semantic content in operational diagnostics. */
  const reportDigest = (preimage: string) => createHash("sha256").update(preimage, "utf8").digest("hex");
  /** Diagnostics are best-effort and carry only operation coordinates and counters, never corpus queries or returned bodies. */
  const recordOperation = async (event: OperationalDiagnosticEvent): Promise<void> => {
    await operationalDiagnostics?.record(event).catch(() => undefined);
  };
  // Retained runtimes can still advertise the built-in tools after the user switches providers.
  // Check the current selection before reading or writing notes; old corpus receipts still identify their original source.
  const requireBuiltInMemory = async (correlationId: string): Promise<void> => {
    if (await projectMemory?.externalProvider?.(correlationId) !== undefined) throw conflict("MCP_MEMORY_PROVIDER_SELECTED");
  };
  /** ADR-350: keep up to 16 screenshots that a report's browser checks cite; this never blocks the submission. */
  const keepBrowserScreenshots = async (report: TaskWorkReport, packet: AgentBridgeTaskPacket, workspaceRoot: string): Promise<void> => {
    const files = [...new Map(report.checks.flatMap(check => browserCheckScreenshots(report, check))
      .map(file => [file.sha256, file] as const)).values()].slice(0, 16);
    if (browserEvidence === undefined || files.length === 0) return;
    const kept = await browserEvidence.keep({ projectId: packet.task.scope.projectId, attemptId: packet.attemptId, workspaceRoot, files }).catch(() => 0);
    await recordOperation({
      severity: kept === files.length ? "info" : "warning",
      code: kept === files.length ? "TASK_BROWSER_SCREENSHOTS_KEPT" : "TASK_BROWSER_SCREENSHOTS_PARTIAL",
      subsystem: "runtime", stage: "taskSubmission", projectId: packet.task.scope.projectId,
      workItemId: packet.task.workItemId, attemptId: packet.attemptId,
      outcome: kept === files.length ? "succeeded" : "degraded", counters: { cited: files.length, kept },
    });
  };

  /** Resolve read-context or Manager authority first, otherwise validate the consultant’s exact Task session. */
  const retrievalAuthority = async (subjectId: string) => {
    const reader = await readContext?.authority(subjectId);
    if (reader !== undefined) return reader.corpus;
    const manager = await managerContext?.authority(subjectId);
    if (manager !== undefined) return manager.corpus;
    if (consultantTasks === undefined) throw unavailable("PROJECT_CORPUS_UNAVAILABLE");
    const session = bridge.contextSession?.(subjectId) ?? bridge.workingSetSession(subjectId);
    return corpusAuthority(session, await consultantTasks.validate(session.packet));
  };
  if (diagnostics && clock) registerAgentTraceRoutes(server, {
    reader: diagnostics, now: () => clock.now(),
    authorize: async subjectId => {
      const current = await retrievalAuthority(subjectId);
      return { projectId: current.projectId, validate: async () => {
        const latest = await retrievalAuthority(subjectId);
        if (latest.projectId !== current.projectId || latest.attemptId !== current.attemptId)
          throw conflict("AGENT_TRACE_AUTHORITY_CHANGED");
      } };
    },
  });

  /** Read only the fixed participant/sequence slots named by the authored deliberation contract. */
  const readDeliberationRecords = async (
    contract: AgentDeliberationContract,
    authority: import("../application/index.js").CollaborationAuthority,
  ): Promise<MemoryRecordVersion[]> => {
    if (!projectMemory) throw unavailable("AGENT_DELIBERATION_UNAVAILABLE");
    const records = await Promise.all(contract.participantAgentIds.flatMap((agentId) =>
      Array.from({ length: contract.maxContributionsPerParticipant }, (_, index) =>
        projectMemory.readMemory(deliberationRecordId(authority.projectId, contract.sessionId, agentId, index + 1), authority))));
    return records.filter((record): record is MemoryRecordVersion => record !== undefined);
  };
  server.get("/agent/v1/task", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    const packet = bridge.task(request.orchestraAuth.subjectId);
    if (packet === null) throw notFound();
    await reply.send(packet);
  });

  /** Generate one image for the exact live Task; the service, never the model, owns credentials and workspace writes. */
  server.post("/agent/v1/images/generate", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (!imageGeneration) throw unavailable("IMAGE_GENERATION_UNAVAILABLE");
    const body = object(request.body);
    const keys = Object.keys(body).sort();
    if (keys.join(",") !== "prompt,requestKey" && keys.join(",") !== "aspectRatio,prompt,requestKey") throw invalid();
    const prompt = body["prompt"], requestKey = body["requestKey"], aspectRatio = body["aspectRatio"];
    if (typeof prompt !== "string" || prompt.trim().length === 0 || prompt.length > 4_000 ||
      typeof requestKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(requestKey) ||
      request.headers["idempotency-key"] !== requestKey ||
      (aspectRatio !== undefined && !["1:1", "16:9", "9:16", "4:3", "3:4"].includes(String(aspectRatio)))) throw invalid();
    try {
      await reply.send(await imageGeneration.generate({ subjectId: request.orchestraAuth.subjectId, prompt,
        requestKey, ...(aspectRatio === undefined ? {} : { aspectRatio: aspectRatio as string }) }));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (/^IMAGE_[A-Z0-9_]{1,100}$/u.test(code)) throw code === "IMAGE_GENERATION_OUTCOME_UNCERTAIN" ||
        code === "IMAGE_REQUEST_KEY_CONFLICT" ? conflict(code) : unavailable(code);
      throw error;
    }
  });

  /** ADR-266: one bounded section of the exact packet; the default index lists sections and sizes. */
  server.get("/agent/v1/task/context", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    const packet = bridge.task(request.orchestraAuth.subjectId);
    if (packet === null) throw notFound();
    const query = (request.query ?? {}) as Record<string, unknown>;
    const part = query["part"] === undefined ? undefined
      : typeof query["part"] === "string" && /^[0-9]{1,6}$/u.test(query["part"]) ? Number(query["part"]) : -1;
    if (query["section"] === "research" && query["recordId"] !== undefined) throw invalid("TASK_CONTEXT_RECORD_INVALID");
    // ADR-354: a research Task's run is read live, never from the packet copied at the turn's start.
    const specification = packet.task.executionContract?.research;
    if (query["section"] === "research") {
      if (specification === undefined || research === undefined) throw invalid("TASK_CONTEXT_SECTION_INVALID");
      if (part !== undefined && part < 0) throw invalid("TASK_CONTEXT_PART_INVALID");
      try {
        await reply.send(await research.context({ projectId: packet.task.scope.projectId, taskId: packet.task.workItemId, specification, part: part ?? 0 }));
      } catch (error) { throw researchFailure(error); }
      return;
    }
    const section = contextRead(() => consultantTaskContextSection(packet, { section: query["section"], part, recordId: query["recordId"] }, reportDigest));
    await reply.send(specification === undefined || research === undefined || !("sections" in section) ? section : { ...section,
      sections: [...section.sections, { section: "research", bytes: 0, parts: 1,
        description: "This research run, read live: part 0 is where it stands with its latest entries; part N is page N of the journal, oldest first." }] });
  });

  /** ADR-354: the research Task's exact live owner records one typed journal step. */
  server.post("/agent/v1/research/steps", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (research === undefined || consultantTasks === undefined) throw unavailable("RESEARCH_RUN_UNAVAILABLE");
    const body = object(request.body, "RESEARCH_STEP_INVALID");
    rejectPeerRoutingKeys(body);
    exactKeys(body, ["step", "idempotencyKey"], "RESEARCH_STEP_INVALID");
    const idempotencyKey = identifier(body["idempotencyKey"], "RESEARCH_STEP_INVALID");
    const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
    const state = await consultantTasks.validate(session.packet);
    const specification = state.executionContract?.research;
    if (specification === undefined) throw conflict("RESEARCH_TASK_REQUIRED");
    try {
      await reply.code(201).send(await research.record({ projectId: state.projectId, taskId: state.id, agentId: session.packet.agentId,
        attemptId: session.packet.attemptId, specification, step: body["step"], idempotencyKey }));
    } catch (error) { throw researchFailure(error); }
  });

  /** ADR-266: live reads of the Task's linked work only; other project work stays behind the Manager and corpus. */
  server.get("/agent/v1/task/related", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (consultantTasks === undefined) throw unavailable("RELATED_WORK_UNAVAILABLE");
    const packet = bridge.task(request.orchestraAuth.subjectId);
    if (packet === null) throw notFound();
    const query = (request.query ?? {}) as Record<string, unknown>;
    const jira = await consultantTasks.project(packet);
    await reply.send(contextRead(() => consultantRelatedWork(jira, packet, { workItemId: query["workItemId"] }, consultantTasks.limits)));
  });

  /** Explicitly reject ambient peer addressing and scheduling; admitted technical collaboration has its own scoped routes. */
  const refusePeerCommunication = async (request: {
    readonly orchestraAuth: { readonly method: string };
  }): Promise<never> => {
    requireAttempt(request.orchestraAuth.method);
    throw forbidden("AGENT_PEER_COMMUNICATION_PROHIBITED");
  };
  for (const path of [
    "/agent/v1/peers",
    "/agent/v1/peers/*",
    "/agent/v1/address",
    "/agent/v1/address/*",
    "/agent/v1/addresses",
    "/agent/v1/addresses/*",
    "/agent/v1/directory",
    "/agent/v1/directory/*",
    "/agent/v1/agents",
    "/agent/v1/agents/*",
    "/agent/v1/messages",
    "/agent/v1/messages/*",
    "/agent/v1/mailbox",
    "/agent/v1/mailbox/*",
    "/agent/v1/wake",
    "/agent/v1/wake/*",
    "/agent/v1/schedule",
    "/agent/v1/schedule/*",
    "/agent/v1/delegate",
    "/agent/v1/delegate/*",
    "/agent/v1/connect",
    "/agent/v1/connect/*",
  ]) {
    server.all(path, refusePeerCommunication);
  }

  // Hash bytes as Fastify reads its bounded body, before JSON parsing and report preparation.
  // Only a server-selected conversation binding may accompany this private proof.
  const requestDigests = new WeakMap<object, string>();
  server.post("/agent/v1/updates", { preParsing: async (request, _reply, payload) => {
    const digest = createHash("sha256");
    const stream = Object.assign(new Transform({ transform(chunk: Buffer, _encoding, done) {
      digest.update(chunk); stream.receivedEncodedLength += chunk.length; done(null, chunk);
    } }), { receivedEncodedLength: 0 });
    payload.once("error", error => stream.destroy(error));
    stream.once("end", () => requestDigests.set(request, digest.digest("hex")));
    return payload.pipe(stream);
  } }, async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    const body = object(
      request.body,
      "AGENT_BRIDGE_UPDATE_ENVELOPE_INVALID",
    );
    rejectPeerRoutingKeys(body);
    const legacyUpdateKeys = [
      "kind",
      "summary",
      "idempotencyKey",
      "artifactRefs",
      "checkRefs",
    ];
    const optionalUpdateKeys = [
      "files",
      "checks",
      "reportOnly",
      "repositoryChanges",
      "selfCheckReport",
      "evidenceRefs",
      "risks",
      "reviewReport",
      "suggestedRespondent",
    ]
      .filter((key) => body[key] !== undefined);
    exactKeys(
      body,
      [...legacyUpdateKeys, ...optionalUpdateKeys],
      "AGENT_BRIDGE_UPDATE_ENVELOPE_INVALID",
    );
    let update: AgentTaskUpdate = {
      ...(body["selfCheckReport"] === undefined ? {} : { selfCheckReport: parseTaskSelfCheckReport(body["selfCheckReport"]) }),
      kind: kind(body["kind"], "AGENT_BRIDGE_UPDATE_KIND_INVALID"),
      summary: text(
        body["summary"],
        4_096,
        "AGENT_BRIDGE_UPDATE_SUMMARY_INVALID",
      ),
      idempotencyKey: identifier(
        body["idempotencyKey"],
        "AGENT_BRIDGE_UPDATE_IDEMPOTENCY_KEY_INVALID",
      ),
      // ADR-336: a repeated reference or risk is kept once rather than refused.
      artifactRefs: unique(refs(
        body["artifactRefs"],
        "AGENT_BRIDGE_UPDATE_ARTIFACT_REFS_INVALID",
      )),
      checkRefs: unique(refs(
        body["checkRefs"],
        "AGENT_BRIDGE_UPDATE_CHECK_REFS_INVALID",
      )),
      ...(body["evidenceRefs"] === undefined
        ? {}
        : {
            evidenceRefs: unique(refs(
              body["evidenceRefs"],
              "AGENT_BRIDGE_UPDATE_EVIDENCE_REFS_INVALID",
            )),
          }),
      ...(body["risks"] === undefined
        ? {}
        : {
            risks: unique(optionalTextArray(
              body["risks"],
              32,
              1_024,
              "AGENT_BRIDGE_UPDATE_RISKS_INVALID",
            )),
          }),
      ...(body["reviewReport"] === undefined
        ? {}
        : { reviewReport: parseReviewTaskReport(body["reviewReport"]) }),
      ...(body["suggestedRespondent"] === undefined
        ? {}
        : {
            suggestedRespondent: identifier(
              body["suggestedRespondent"],
              "AGENT_QUESTION_SUGGESTED_RESPONDENT_INVALID",
            ),
          }),
    };
    if (
      update.suggestedRespondent !== undefined &&
      update.kind !== "question"
    ) {
      throw invalid("AGENT_QUESTION_SUGGESTED_RESPONDENT_INVALID");
    }
    let terminalRequest: import("../domain/index.js").AgentTerminalRequestReceipt | undefined;
    if (update.kind === "submission") {
      const header = request.headers["x-orchestra-terminal-binding"];
      if (header !== undefined) {
        const expected = bridge.terminalRuntimeBinding?.(request.orchestraAuth.subjectId);
        let supplied: unknown;
        try {
          if (typeof header !== "string" || header.length > 4096 || !/^[A-Za-z0-9_-]+$/u.test(header)) throw new Error("header");
          supplied = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
        } catch { throw invalid("AGENT_BRIDGE_RUNTIME_BINDING_INVALID"); }
        const requestDigest = requestDigests.get(request);
        if (!expected || !isDeepStrictEqual(supplied, expected) || requestDigest === undefined) {
          throw invalid("AGENT_BRIDGE_RUNTIME_BINDING_INVALID");
        }
        // Preserve the proxy's exact property order: its identity hash predates this additive proof.
        const binding = supplied as import("../domain/index.js").AgentTaskBinding;
        terminalRequest = { binding, requestDigest, requestIdentityHash: reportDigest(JSON.stringify([
          binding, "POST", "/agent/v1/updates", update.idempotencyKey,
        ])) };
      }
    }
    let submittingOwner: AgentBridgeTaskPacket | undefined;
    const deliver = async (): Promise<import("../application/agent-bridge-service.js").AgentBridgeSubmissionReceipt> => {
      try {
        const reported = taskReportInput(body);
        if (reported && update.kind !== "submission") throw invalid("TASK_WORK_REPORT_SUBMISSION_REQUIRED");
        if (update.kind === "submission") {
          if (consultantTasks === undefined) throw notFound();
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          submittingOwner = packet;
          // Permit only the freshly prepared output revision or artifacts already granted by the review subject.
          const authorizedReviewOutputs = new Set(packet.resolved?.reviewSubject?.artifactRefs ?? []);
          update = tidySubmission(update, packet, authorizedReviewOutputs);
          // Recover an already-prepared submission before repeating Git/output preparation. The Task service still validates the replayed report.
          const replay = await consultantTasks.replaySubmission?.(packet, update, reported ? taskReportDigest(reported, reportDigest) : undefined);
          if (replay !== undefined) update = replay;
          else {
            const state = await consultantTasks.validate(packet);
            if (reported?.repositoryChanges !== undefined && state.executionContract?.git === undefined) {
              throw invalid("TASK_REPOSITORY_CHANGES_GIT_REQUIRED");
            }
            const context = packet.resolved ?
              [packet.resolved.objective, ...(packet.resolved.requirements ?? []), ...(packet.resolved.acceptanceCriteria ?? [])] : [];
            let sceneGap: string | undefined;
            let designGap: string | undefined;
            let captureRoot: string | undefined;
            let captured: Awaited<ReturnType<NonNullable<typeof workingSetResources>["snapshot"]>>["files"];
            if (reported) {
              if (!workingSetResources) throw unavailable("TASK_WORK_REPORT_SNAPSHOT_UNAVAILABLE");
              const session = bridge.workingSetSession(request.orchestraAuth.subjectId);
              const reportedPaths = [...new Set([...reported.files, ...reported.checks.flatMap(check => check.files)])];
              // Each list can be valid by itself while their union exceeds the report contract.
              // Give the current owner a repairable receipt before starting a workspace read.
              if (reportedPaths.length > 64) {
                const reasonCode = "TASK_REPORT_FILES_LIMIT_EXCEEDED";
                const receipt = await bridge.update(request.orchestraAuth.subjectId,
                  incompleteObservation({ ...update, summary: "The owner can narrow the file citations on this Task.",
                    idempotencyKey: "evidence-repair:" + reportDigest(JSON.stringify([update.idempotencyKey, reported, reasonCode])) }));
                return { ...receipt, outcome: "needsWork", reasonCode,
                  guidance: "This report cites " + reportedPaths.length + " distinct paths. The limit is 64 across files and all checks[].files combined. " +
                    "Keep all deliverables and required evidence. Omit only redundant or unrelated citations, leave files intact and resubmit on this same Task. " +
                    "If the required set alone exceeds 64, report the blocker." };
              }
              const snapshot = await workingSetResources.snapshot(session.workspaceRoot, session.packet, reportedPaths);
              captured = snapshot.files;
              captureRoot = session.workspaceRoot;
              const missing = missingReportFiles(reported, captured ?? []);
              if (missing) {
                const { reasonCode, guidance } = missing;
                const receipt = await bridge.update(request.orchestraAuth.subjectId,
                  incompleteObservation({ ...update, summary: "Reported files are missing. The owner can repair the submission on this Task.",
                    idempotencyKey: "evidence-repair:" + reportDigest(JSON.stringify([update.idempotencyKey, reported, guidance])) }));
                return { ...receipt, outcome: "needsWork", reasonCode, guidance };
              }
              const report = bindTaskWorkReport(reported, {
                taskId: state.id, attemptId: packet.attemptId, workspaceDigest: snapshot.digest, files: snapshot.files ?? [], digest: reportDigest,
              });
              const policy = sceneEvidencePolicy(packet.task, context, reported.files);
              let scene = bindSceneReceipt(server, packet.task.scope.projectId, report, reported.files, policy);
              // Resolve custody only if a managed export lacks proof on this attempt. Never take a
              // producer ID or receipt from the reporting agent. Unavailable evidence stays a gap.
              if (scene.gap && policy && !policy.avoidBlender && !policy.avoidMcp && !policy.providerConflict &&
                  reported.files.some(path => path.startsWith("output/three-d/")) && workingSetResources.inheritedSceneSources) {
                const inherited = await workingSetResources.inheritedSceneSources(packet).catch(() => undefined);
                if (inherited) scene = bindSceneReceipt(server, packet.task.scope.projectId, report, reported.files, policy, inherited);
              }
              sceneGap = scene.gap;
              const native = state.kind === "design" && state.executionContract?.action === "work" &&
                (state.executionContract.artifactPolicy === "workspaceChanges" ||
                  (state.executionContract.artifactPolicy === "projectOutput" && report.reportOnly === true)) && designs?.bindAttemptChecks
                ? await designs.bindAttemptChecks(state.tenantId, state.projectId, packet.agentId, scene.report) : undefined;
              designGap = native?.gap;
              update = withTaskWorkReport(update, native?.report ?? scene.report);
              await keepBrowserScreenshots(report, packet, session.workspaceRoot);
            }
            // Only a fresh report can need repair. A replay returns the original receipt above.
            // Never stage files or change the Git branch before the owner has checked the deliverables.
            let gap = creativeReviewGap(packet.task, reported, update.workReport, captured, context) ?? sceneGap ?? designGap ??
              (reported && update.workReport && captureRoot ? await visualPixelGap(packet.task, update.workReport, reported.files,
                captureRoot, browserEvidence?.compare?.bind(browserEvidence, packet.task.scope.projectId, packet.attemptId)) : undefined);
            if (!gap && reported && update.workReport && captureRoot && browserEvidence?.playtest) {
              const replay = await checkSubmittedBrowser(packet.task, update.workReport, reported.files, captureRoot, reportDigest,
                browserEvidence.playtest.bind(browserEvidence, packet.task.scope.projectId, packet.attemptId));
              gap = replay.gap;
              if (replay.report) update = withTaskWorkReport({ ...update,
                checkRefs: update.checkRefs.filter(ref => ref !== replay.replaced) }, replay.report);
            }
            if (gap) {
              const reasonCode = "CREATIVE_CHECKS_INCOMPLETE";
              const receipt = await bridge.update(request.orchestraAuth.subjectId,
                incompleteObservation({ ...update, summary: "Creative verification is incomplete. The owner will check the result on this Task.",
                  idempotencyKey: "creative-repair:" + reportDigest(JSON.stringify([update.idempotencyKey, reasonCode, gap])) }));
              return { ...receipt, outcome: "needsWork", reasonCode, guidance: boundedRepair(gap) };
            }
            // Incomplete self-checks stay on this Task and emit progress instead of a terminal completion.
            if (taskReportNeedsWork(state.executionContract, update)) {
              await consultantTasks.submit(packet, update);
              const receipt = await bridge.update(request.orchestraAuth.subjectId, incompleteObservation(update));
              return { ...receipt, outcome: "needsWork", reasonCode: "TASK_CHECKS_INCOMPLETE", guidance: failedCheckRepair(update) };
            }
            if (state.executionContract?.deliberation?.chatroom !== undefined) {
              if (!clock) throw unavailable("CHATROOM_CLOCK_UNAVAILABLE");
              const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ??
                bridge.workingSetSession(request.orchestraAuth.subjectId);
              requireMemoryAuthority(session, state);
              const contract = requireDeliberationAuthority(state.executionContract.deliberation, packet.agentId,
                state.executionContract.deliberation.sessionId);
              const progress = chatroomProgress(contract,
                await readDeliberationRecords(contract, agentMemoryAuthority(session, state)), clock.now());
              if (!progress.participants.find((item) => item.agentId === packet.agentId)?.completionEligible) {
                throw conflict("CHATROOM_PEER_REPLY_REQUIRED");
              }
            }
            // Prepare the candidate against the bound checkout and revalidate the Git contract around native work.
            if (state.executionContract?.git !== undefined) {
              if (projectGit === undefined) throw unavailable("PROJECT_GIT_UNAVAILABLE");
              const session = bridge.workingSetSession(request.orchestraAuth.subjectId);
              const git = state.executionContract.git;
              const candidate = await projectGit.prepareSubmission({
                ...(reported?.repositoryChanges === undefined ? {} : { repositoryChanges: reported.repositoryChanges }),
                packet, workspace: session.workspaceRoot, fence: session.continuity.fence, git,
                validate: async () => {
                  const current = await consultantTasks.validate(packet);
                  if (JSON.stringify(current.executionContract?.git) !== JSON.stringify(git)) throw conflict("PROJECT_GIT_TASK_BINDING_STALE");
                },
              });
              // An investigation can finish without a change card. Keep real edits
              // and explicit merge/push results reviewable, including no-op delivery.
              if (candidate.changedPaths?.length !== 0 ||
                  git.operation !== "work" || taskGitHasTarget(git)) {
                update = { ...update, artifactRefs: [...new Set([
                  ...update.artifactRefs, `artifact:git-candidate:${candidate.candidateId}`,
                ])] };
              }
            }
            const reportOnly = reported?.reportOnly === true && (taskAction(packet).action ?? "work") === "work";
            const prepared = reportOnly ? null : await projectOutputs?.prepareSubmission({
              projectId: packet.task.scope.projectId,
              attemptId: packet.attemptId,
              ...taskAction(packet),
              ...(reported === undefined || update.workReport === undefined ? {} : {
                reportedFiles: update.workReport.files.filter(file => reported.files.includes(file.path)),
              }),
            });
            if (prepared !== undefined && prepared !== null) {
              update = {
                ...update,
                artifactRefs: [...new Set([...update.artifactRefs, `artifact:project-output-revision:${prepared.revision}`])],
              };
            }
          }
          // Persist the checked Task submission before notifying the bridge; a still-active Task remains a repairable progress result.
          const submitted = await consultantTasks.submit(packet, update, terminalRequest, { deferSettlement: true });
          if (submitted?.lifecycle === "IN_PROGRESS") {
            const receipt = await bridge.update(request.orchestraAuth.subjectId, incompleteObservation(update));
            return { ...receipt, outcome: "needsWork" };
          }
        }
        // Await inside the try: a refused update (a stale attempt's question, a replayed submission) is mapped below.
        return await bridge.update(request.orchestraAuth.subjectId, update);
      } catch (error) {
        // ADR-336: changes the rules refuse go back to the same owner with every file named.
        const repairs = projectGitChangeRepairs(error);
        if (repairs !== undefined && repairs.length > 0) {
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          await consultantTasks?.validate(packet);
          const receipt = await bridge.update(request.orchestraAuth.subjectId,
            incompleteObservation({ ...update,
              summary: "Some changes can't be committed as they are. This Task remains in progress for the owner to repair.",
              idempotencyKey: `git-repair:${reportDigest(JSON.stringify([update.idempotencyKey, PROJECT_GIT_CHANGES_NEED_REPAIR, repairs]))}` }));
          return { ...receipt, outcome: "needsWork", reasonCode: PROJECT_GIT_CHANGES_NEED_REPAIR,
            guidance: projectGitRepairGuidance(repairs) };
        }
        if (error instanceof Error && ["PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED", "PROJECT_GIT_REPORTED_CHANGE_MISSING"].includes(error.message)) {
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          await consultantTasks?.validate(packet);
          const guidance = error.message === "PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED"
            ? "Edits awaiting commit. The intended repositoryChanges.paths still contain edits outside the submitted commit. Continue this same Task, checkout and conversation: when authorized, commit only those intended edits and submit again. Preserve unrelated work. If the user explicitly requested no commit, use repositoryChanges.mode=keepUncommitted and explain that delivery. No new Task or Manager approval is needed. Reuse checks whose evidence remains valid."
            : "The candidate commit does not contain every declared repository change. Check repositoryChanges.paths against the candidate commit in this same Task checkout; commit missing intended edits when authorized, or remove paths the Task did not change. This result was computed before checking the project target. Report-only findings need no repositoryChanges. Do not create a new Task or commit unrelated work.";
          const receipt = await bridge.update(request.orchestraAuth.subjectId,
            incompleteObservation({ ...update, summary: error.message === "PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED"
              ? "Edits awaiting commit. The intended repository files are not yet committed; this Task remains in progress."
              : "Candidate changes are incomplete. The declared paths do not match the Task checkout's candidate commit; this Task remains in progress.",
              idempotencyKey: `git-repair:${reportDigest(JSON.stringify([update.idempotencyKey, error.message]))}` }));
          return { ...receipt, outcome: "needsWork", reasonCode: error.message, guidance };
        }
        if (error instanceof Error && error.message === "PROJECT_GIT_MERGE_TARGET_NOT_UPDATED") {
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          await consultantTasks?.validate(packet);
          const guidance = "The project branch has not received the requested commits. Continue this same Task: use PROJECT_REPOSITORY_JSON.root as the merge destination and taskWorkspace as the source. Verify ancestry in root, then submit again. A merge in taskWorkspace alone is not project delivery. Do not create another Task or repeat a push.";
          const receipt = await bridge.update(request.orchestraAuth.subjectId,
            incompleteObservation({ ...update, summary: guidance,
              idempotencyKey: `git-repair:${reportDigest(JSON.stringify([update.idempotencyKey, error.message]))}` }));
          return { ...receipt, outcome: "needsWork", reasonCode: error.message, guidance };
        }
        const reasonCode = isBridgeTransportError(error) ? error.orchestraReasonCode : stableReasonCode(error, "");
        if (update.kind === "submission" && reasonCode === "PROJECT_GIT_SOURCE_NOT_INTEGRATED" && consultantTasks !== undefined) {
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          const state = await consultantTasks.validate(packet);
          const git = state.executionContract?.git;
          if (git?.operation === "work" && !taskGitHasTarget(git) && (git.sourceCandidates?.length ?? 0) > 0) {
            const guidance = "This Task's submitted commit must contain every exact executionContract.git.sourceCandidates commit. " +
              "Continue this same Task, retained checkout and conversation: verify each declared candidate and commit, then merge only missing declared sources into your Task branch. " +
              "The sharedCheckout label does not prove those sources are already in this retained checkout. Sources already contained need no repeated merge. " +
              "VERIFYING alone does not require another human approval to use these admitted sources; honor explicit human constraints and separate review decisions. " +
              "Preserve unrelated work, ownedPaths and actual conflicts. If exact source custody no longer matches or a conflict cannot be resolved within scope, report that precise blocker to @agent. " +
              "Run the required affected checks and submit again in this same Task. Do not reset, switch branches, rewrite the contract, change the project target or publish without its typed grant.";
            const receipt = await bridge.update(request.orchestraAuth.subjectId,
              incompleteObservation({ ...update,
                summary: "Declared dependency sources are not integrated into this Task's submitted commit. This Task remains in progress for its owner to repair.",
                idempotencyKey: `git-repair:${reportDigest(JSON.stringify([update.idempotencyKey, reasonCode]))}` }));
            return { ...receipt, outcome: "needsWork", reasonCode, guidance };
          }
        }
        const reportRepair = Object.hasOwn(REPORT_REPAIRS, reasonCode) ? REPORT_REPAIRS[reasonCode] : undefined;
        if (update.kind === "submission" && reportRepair !== undefined) {
          const packet = bridge.executionTask(request.orchestraAuth.subjectId);
          await consultantTasks?.validate(packet);
          const receipt = await bridge.update(request.orchestraAuth.subjectId,
            incompleteObservation({ ...update, summary: reportRepair.summary,
              idempotencyKey: `report-repair:${reportDigest(JSON.stringify([update.idempotencyKey, reasonCode]))}` }));
          return { ...receipt, outcome: "needsWork", reasonCode, guidance: reportRepair.guidance };
        }
        throw consultantTaskFailure(error);
      }
    };
    const receipt = update.kind === "submission" && bridge.deliverSubmission
      ? await bridge.deliverSubmission(request.orchestraAuth.subjectId, update.idempotencyKey,
        reportDigest(JSON.stringify([requestDigests.get(request), terminalRequest?.binding ?? null])), deliver)
      : await deliver();
    // A durable bridge receipt, never the owner's prose, establishes each repair opportunity.
    // Concurrent retries can join the same delivery promise. Only the original request
    // has the bound report. A joining request cannot attest to that report again.
    if (operationalDiagnostics && (submittingOwner || update.kind !== "submission") &&
        (receipt.guidance || ["submission", "question", "blocked"].includes(receipt.kind))) {
      try {
        const packet = submittingOwner ?? bridge.executionTask(request.orchestraAuth.subjectId);
        const { workItemId, attemptId } = receipt;
        if (packet.task.workItemId === workItemId && packet.attemptId === attemptId) {
          const accepted = receipt.kind === "submission" && !receipt.outcome;
          const report = accepted && update.workReport;
          const operationId = report ? "report:" + reportDigest(JSON.stringify([
            workItemId, attemptId, report.files.map(file => file.referenceId), report.checks.map(check => check.referenceId),
          ])) : "receipt:" + reportDigest(receipt.eventRef);
          await recordOperation({
            severity: "info", stage: "taskSubmission", subsystem: "runtime", workItemId, attemptId,
            code: accepted ? "TASK_OWNER_SUBMISSION_ACCEPTED" :
              receipt.outcome === "needsWork" ? "TASK_REPAIR_GUIDANCE_ISSUED" : "TASK_OWNER_INPUT_REQUESTED",
            outcome: accepted ? "succeeded" : "degraded", operationId, projectId: packet.task.scope.projectId,
            runId: "owner:" + reportDigest(JSON.stringify([packet.agentId, packet.executorId, packet.task.assignmentGeneration])),
            counters: { directed: Number(!!(packet.task.executionContract ?? packet.task.managerTask)?.humanDirection) },
          });
        }
      } catch { /* Session revocation or diagnostic failure cannot change an already committed receipt. */ }
    }
    await reply.code(202).send(receipt);
  });

  server.get("/agent/v1/task/validate", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (consultantTasks === undefined) throw notFound();
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    try {
      const state = await consultantTasks.validate(packet);
      await reply.send({
        workItemId: state.id,
        lifecycle: state.lifecycle,
        version: state.version,
      });
    } catch (error) {
      throw consultantTaskFailure(error);
    }
  });

  server.post("/agent/v1/reports/read", async (request, reply) => {
    requireRead(request.orchestraAuth.method);
    if (projectMemory?.readReport === undefined || consultantTasks === undefined) throw unavailable("PROJECT_REPORT_UNAVAILABLE");
    const body = object(request.body, "PROJECT_REPORT_INVALID");
    exactKeys(body, ["recordId"], "PROJECT_REPORT_INVALID");
    const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
    const reader = await readContext?.authority(request.orchestraAuth.subjectId);
    const authority = reader?.memory ?? manager?.memory ?? await (async () => {
      const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
      const state = await consultantTasks.validate(session.packet);
      requireMemoryAuthority(session, state);
      return agentMemoryAuthority(session, state);
    })();
    try {
      const result = await projectMemory.readReport(identifier(body["recordId"], "PROJECT_REPORT_INVALID"), authority);
      await readContext?.authority(request.orchestraAuth.subjectId);
      await recordOperation({
        severity: "info",
        code: "PROJECT_MEMORY_REPORT_FETCHED",
        subsystem: "runtime",
        stage: "memoryRetrieval",
        projectId: authority.projectId,
        operationId: identifier(body["recordId"], "PROJECT_REPORT_INVALID"),
        outcome: "succeeded",
      });
      await reply.send(result);
    }
    catch (error) {
      if (isBridgeTransportError(error)) throw error;
      if (error instanceof Error && error.name === "CollaborationServiceError") throw memoryFailure(error);
      throw unavailable(stableReasonCode(error, "PROJECT_REPORT_READ_FAILED"));
    }
  });
  // ADR-315: a Task that cites Diagrams/<name> can open it; the Agent, subagents and readers read the same views.
  for (const operation of ["list", "read"] as const) {
    server.post(`/agent/v1/diagrams/${operation}`, async (request, reply) => {
      requireRead(request.orchestraAuth.method);
      if (diagrams === undefined || consultantTasks === undefined) throw unavailable("PROJECT_DIAGRAMS_UNAVAILABLE");
      const body = object(request.body, "PROJECT_DIAGRAM_INVALID");
      exactKeys(body, operation === "list" ? [] : body["revision"] === undefined ? ["name"] : ["name", "revision"], "PROJECT_DIAGRAM_INVALID");
      const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
      const reader = await readContext?.authority(request.orchestraAuth.subjectId);
      const authority = reader?.memory ?? manager?.memory ?? await (async () => {
        const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
        const state = await consultantTasks.validate(session.packet);
        requireMemoryAuthority(session, state);
        return agentMemoryAuthority(session, state);
      })();
      if (operation === "list") {
        await reply.send({ diagrams: await diagrams.list(authority.tenantId, authority.projectId) });
        return;
      }
      const name = body["name"];
      if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)) throw invalid("PROJECT_DIAGRAM_INVALID");
      const revision = body["revision"];
      if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw invalid("PROJECT_DIAGRAM_INVALID");
      const found = await diagrams.read(authority.tenantId, authority.projectId, name, revision as number | undefined);
      if (found === undefined) throw Object.assign(new Error("DIAGRAM_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DIAGRAM_NOT_FOUND" });
      await reply.send({ diagram: found.diagram, outline: found.outline, cite: `Diagrams/${name}` });
    });
  }
  // All live roles may consult the same offline references. Validate the current
  // grant without reading project files, invoking a provider or changing work.
  server.post("/agent/v1/engineering/skill", async (request, reply) => {
    requireRead(request.orchestraAuth.method);
    await retrievalAuthority(request.orchestraAuth.subjectId);
    const body = object(request.body, "ENGINEERING_SKILL_INVALID");
    const skill = body["skill"];
    exactKeys(body, skill === undefined ? [] : ["skill"], "ENGINEERING_SKILL_INVALID");
    if (skill !== undefined && !isEngineeringSkill(skill)) throw invalid("ENGINEERING_SKILL_INVALID");
    await reply.send(skill === undefined ? { skills: engineeringSkillCatalog() } : { id: skill, instructions: engineeringSkillInstructions(skill) });
  });
  // ADR-360: a Task that cites Designs/<name> can open it; the Agent, subagents and readers read the same views.
  // ADR-366: they also see a screen as an image, or open the design in their own browser at a screen's width.
  for (const operation of ["list", "read", "image", "target", "skill"] as const) {
    server.post(`/agent/v1/designs/${operation}`, async (request, reply) => {
      requireRead(request.orchestraAuth.method);
      const body = object(request.body, "PROJECT_DESIGN_INVALID");
      const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
      const reader = await readContext?.authority(request.orchestraAuth.subjectId);
      const authority = reader?.memory ?? manager?.memory ?? await (async () => {
        if (consultantTasks === undefined) throw unavailable("PROJECT_DESIGNS_UNAVAILABLE");
        const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
        const state = await consultantTasks.validate(session.packet);
        requireMemoryAuthority(session, state);
        return agentMemoryAuthority(session, state);
      })();
      if (operation === "skill") {
        const skill = body["skill"];
        exactKeys(body, skill === undefined ? [] : ["skill"], "DESIGN_SKILL_INVALID");
        if (skill !== undefined && !isTaskDesignSkill(skill)) throw invalid("DESIGN_SKILL_INVALID");
        await reply.send(skill === undefined ? { skills: taskDesignSkillCatalog() } : { id: skill, instructions: taskDesignSkillInstructions(skill) });
        return;
      }
      if (designs === undefined) throw unavailable("PROJECT_DESIGNS_UNAVAILABLE");
      // Only a design read accepts a token file request (ADR-476).
      const optional = operation === "read" ? ["screen", "revision", "tokens"] : ["screen", "revision"];
      exactKeys(body, operation === "list" ? [] : ["name", ...optional.filter((key) => body[key] !== undefined)], "PROJECT_DESIGN_INVALID");
      if (operation === "list") {
        await reply.send({ designs: await designs.list(authority.tenantId, authority.projectId) });
        return;
      }
      const name = body["name"];
      if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(name)) throw invalid("PROJECT_DESIGN_INVALID");
      const revision = body["revision"];
      if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw invalid("PROJECT_DESIGN_INVALID");
      const screen = body["screen"];
      if (screen !== undefined && (typeof screen !== "string" || screen.trim().length === 0 || screen.length > 200)) throw invalid("PROJECT_DESIGN_INVALID");
      const tokens = body["tokens"];
      if (tokens !== undefined && typeof tokens !== "boolean") throw invalid("PROJECT_DESIGN_INVALID");
      if (tokens === true) {
        if (designs.tokens === undefined) throw unavailable("PROJECT_DESIGNS_UNAVAILABLE");
        const file = await designs.tokens(authority.tenantId, authority.projectId, name, revision as number | undefined);
        if (file === undefined) throw Object.assign(new Error("DESIGN_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DESIGN_NOT_FOUND" });
        await reply.send(file);
        return;
      }
      if (operation === "image" || operation === "target") {
        if (designs.images === undefined) throw unavailable("DESIGN_RENDER_UNAVAILABLE");
        const scope = { tenantId: authority.tenantId, projectId: authority.projectId };
        const named = { name, ...(screen === undefined ? {} : { screen: screen as string }), ...(revision === undefined ? {} : { revision: revision as number }) };
        try {
          if (operation === "image") {
            const { bytes, mediaType, ...shown } = await designs.images.image(scope, named);
            await reply.header("Cache-Control", "no-store").send({ ...shown, cite: `Designs/${name}`, mediaType, data: Buffer.from(bytes).toString("base64") });
          } else {
            // Like a Preview target, the link goes only to the agent that asked, which opens it in its own browser.
            const { url, expiresAtMs, ...target } = await designs.images.target(scope, named);
            await reply.header("Cache-Control", "no-store").send({ ...target, cite: `Designs/${name}`, targetUrl: url, expiresAt: new Date(expiresAtMs).toISOString() });
          }
        } catch (error) {
          // A screen the design lacks is the agent's argument to fix, so it keeps its code instead of the uniform not-found.
          if (error instanceof ProjectDesignImageError) {
            throw Object.assign(new Error(error.code), { statusCode: error.code === "DESIGN_SCREEN_UNKNOWN" ? 400 : error.statusCode, orchestraReasonCode: error.code });
          }
          throw error;
        }
        return;
      }
      const found = await designs.read(authority.tenantId, authority.projectId, name, revision as number | undefined, screen as string | undefined);
      if (found === undefined) throw Object.assign(new Error("DESIGN_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "DESIGN_NOT_FOUND" });
      await reply.send({ outline: found.outline, design: found.design, cite: `Designs/${name}`, ...(found.note === undefined ? {} : { note: found.note }) });
    });
  }
  // ADR-389: subagents design too: the whole design at the revision read, or one screen against it, while their Task is their own.
  // ADR-487: or exact edits to a screen and the stylesheet, and (ADR-488) pictures for its slots.
  // A refused document is a completed outcome that says what to fix, so it is the reply rather than an error.
  for (const operation of ["write", "screen", "edit"] as const) {
    server.post(`/agent/v1/designs/${operation}`, async (request, reply) => {
      requireAttempt(request.orchestraAuth.method);
      const save = designs?.save, saveScreen = designs?.saveScreen, editScreen = designs?.editScreen;
      if (save === undefined || saveScreen === undefined || (operation === "edit" && editScreen === undefined) || consultantTasks === undefined) {
        throw unavailable("PROJECT_DESIGNS_UNAVAILABLE");
      }
      const body = object(request.body, "PROJECT_DESIGN_INVALID");
      // ADR-404: a screen write carries the screen, an HTML design's stylesheet (css), or both. ADR-487: an edit carries its changes.
      const optional = operation === "screen" ? ["screen", "css"] : ["screen", "edits", "cssEdits", "pictures"];
      exactKeys(body, operation === "write" ? ["name", "expectedRevision", "design", "idempotencyKey"]
        : ["name", ...(operation === "screen" ? ["baseRevision"] : []), "idempotencyKey", ...optional.filter((key) => body[key] !== undefined)], "PROJECT_DESIGN_INVALID");
      const idempotencyKey = identifier(body["idempotencyKey"], "PROJECT_DESIGN_INVALID");
      const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
      const authority: ProjectDesignAuthority = manager !== undefined
        ? { tenantId: manager.memory.tenantId, projectId: manager.memory.projectId, actor: { kind: "agent", id: manager.memory.actorId },
          correlationId: manager.memory.correlationId, classification: [...manager.memory.classification] }
        : await (async () => {
          const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
          const state = await consultantTasks.validate(session.packet);
          requireDesignAuthority(session, state);
          return { tenantId: state.tenantId, projectId: state.projectId,
            actor: { kind: "agent", id: session.packet.agentId, agentAttemptId: session.packet.attemptId },
            correlationId: session.packet.task.scope.journeyId, classification: [...state.classification], subagent: true } as const;
        })();
      if (manager?.sessionKind === "human") throw Object.assign(new Error("MANAGER_TOOL_PROJECT_SESSION_REQUIRED"), {
        statusCode: 403, orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED",
      });
      try {
        const saved = operation === "write"
          ? await save({ name: body["name"], expectedRevision: body["expectedRevision"], design: body["design"], idempotencyKey }, authority)
          : operation === "edit"
            ? await editScreen!({ name: body["name"], ...Object.fromEntries(optional.filter((key) => body[key] !== undefined).map((key) => [key, body[key]])),
              idempotencyKey }, authority)
            : await saveScreen({ name: body["name"], baseRevision: body["baseRevision"], ...(body["screen"] === undefined ? {} : { screen: body["screen"] }),
              ...(body["css"] === undefined ? {} : { css: body["css"] }), idempotencyKey }, authority);
        await reply.header("Cache-Control", "no-store").send({ status: "recorded", ...saved });
      } catch (error) {
        if (!(error instanceof ProjectDesignError)) throw error;
        const refusal = projectDesignRefusal(error.code, error.detail);
        await reply.code(refusal.statusCode).header("Cache-Control", "no-store")
          .send({ status: "rejected", code: error.code, ...(refusal.instruction === undefined ? {} : { instruction: refusal.instruction }) });
      }
    });
  }
  // ADR-316: the artifact catalog, one way for every agent to find and read what the project holds, by type.
  for (const operation of ["list", "read"] as const) {
    server.post(`/agent/v1/artifacts/${operation}`, async (request, reply) => {
      requireRead(request.orchestraAuth.method);
      if (artifacts === undefined || consultantTasks === undefined) throw unavailable("PROJECT_ARTIFACTS_UNAVAILABLE");
      const body = object(request.body, "PROJECT_ARTIFACT_INVALID");
      const allowed = operation === "list" ? ["type", "text", "after"] : ["id", "version", "path"];
      if (Object.keys(body).some((key) => !allowed.includes(key)) || (operation === "read" && body["id"] === undefined)) throw invalid("PROJECT_ARTIFACT_INVALID");
      for (const key of ["type", "text", "after", "id", "path"]) {
        if (body[key] !== undefined && typeof body[key] !== "string") throw invalid("PROJECT_ARTIFACT_INVALID");
      }
      if (body["version"] !== undefined && !Number.isSafeInteger(body["version"])) throw invalid("PROJECT_ARTIFACT_INVALID");
      // The Agent sees every Input; a subagent only those its Task was assigned (ADR-076); a reader none.
      const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
      const reader = await readContext?.authority(request.orchestraAuth.subjectId);
      const scope = reader !== undefined ? { authority: reader.memory, inputs: [] as readonly string[] }
        : manager !== undefined ? { authority: manager.memory, inputs: "all" as const }
        : await (async () => {
          const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ?? bridge.workingSetSession(request.orchestraAuth.subjectId);
          const state = await consultantTasks.validate(session.packet);
          requireMemoryAuthority(session, state);
          const assigned = session.packet.task.inputAttachments ?? [];
          // ADR-420: a read of one of its Inputs names where the subagent's workspace holds its copy.
          return { authority: agentMemoryAuthority(session, state), inputs: assigned.map(({ attachmentId }) => attachmentId),
            inputCopies: new Map(assigned.map(({ attachmentId, relativePath }) => [attachmentId, relativePath] as const)) };
        })();
      const artifactScope = { tenantId: scope.authority.tenantId, projectId: scope.authority.projectId, inputs: scope.inputs,
        ...("inputCopies" in scope ? { inputCopies: scope.inputCopies } : {}), authority: scope.authority };
      let result: unknown;
      try {
        result = operation === "list"
          ? await artifacts.list(artifactScope, {
            ...(body["type"] === undefined ? {} : { type: body["type"] as import("../application/index.js").ProjectArtifactType }),
            ...(body["text"] === undefined ? {} : { text: body["text"] as string }),
            ...(body["after"] === undefined ? {} : { after: body["after"] as string }) })
          : await artifacts.read(artifactScope, body["id"] as string, {
            ...(body["version"] === undefined ? {} : { version: body["version"] as number }),
            ...(body["path"] === undefined ? {} : { path: body["path"] as string }) });
      } catch (error) {
        throw artifactFailure(error);
      }
      // A reader revoked, or an Agent turn superseded, during the read receives nothing.
      await readContext?.authority(request.orchestraAuth.subjectId);
      await managerContext?.authority(request.orchestraAuth.subjectId);
      await reply.send(result);
    });
  }
  server.post("/agent/v1/memory", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (projectMemory === undefined || consultantTasks === undefined) {
      throw unavailable("PROJECT_MEMORY_UNAVAILABLE");
    }
    const body = object(request.body, "PROJECT_MEMORY_COMMAND_INVALID");
    rejectPeerRoutingKeys(body);
    const optional = body["expectedHeadVersion"] === undefined
      ? []
      : ["expectedHeadVersion"];
    exactKeys(body, [
      "key",
      "content",
      "idempotencyKey",
      ...optional,
    ], "PROJECT_MEMORY_COMMAND_INVALID");
    try {
      const manager = await managerContext?.authority(request.orchestraAuth.subjectId);
      if (manager !== undefined) {
        if (manager.sessionKind === "human") throw Object.assign(new Error("MANAGER_TOOL_PROJECT_SESSION_REQUIRED"), {
          statusCode: 403, orchestraReasonCode: "MANAGER_TOOL_PROJECT_SESSION_REQUIRED",
        });
        await requireBuiltInMemory(request.orchestraCorrelationId);
        const key = identifier(body["key"], "PROJECT_MEMORY_COMMAND_INVALID");
        const written = await projectMemory.writeAgentMemory({
          agentKey: key,
          recordId: `memory:${createHash("sha256").update(`${manager.memory.projectId}\u0000${key}`, "utf8").digest("hex").slice(0, 48)}`,
          provenance: { sourceKind: "derived", sourceRef: manager.corpus.rootContextReceiptId,
            attemptId: manager.corpus.attemptId, contextManifestId: manager.corpus.rootContextReceiptId,
            derivedFrom: [manager.corpus.workItemId] },
          content: text(body["content"], 16_384, "PROJECT_MEMORY_COMMAND_INVALID"),
          ...(body["expectedHeadVersion"] === undefined ? {} : {
            expectedHeadVersion: boundedInteger(body["expectedHeadVersion"], 1, Number.MAX_SAFE_INTEGER, "PROJECT_MEMORY_COMMAND_INVALID"),
          }),
          idempotencyKey: identifier(body["idempotencyKey"], "PROJECT_MEMORY_COMMAND_INVALID"),
        }, manager.memory);
        await reply.code(201).send({ recordId: written.recordId, version: written.version,
          governance: written.governance, epistemic: written.epistemic, trust: written.trust, contentHash: written.contentHash,
          ...(written.report === undefined ? {} : { report: written.report }) });
        return;
      }
      const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ??
        bridge.workingSetSession(request.orchestraAuth.subjectId);
      const state = await consultantTasks.validate(session.packet);
      requireMemoryAuthority(session, state);
      await requireBuiltInMemory(request.orchestraCorrelationId);
      const key = identifier(body["key"], "PROJECT_MEMORY_COMMAND_INVALID");
      const recordId = `memory:${createHash("sha256")
        .update(`${state.projectId}\u0000${key}`, "utf8")
        .digest("hex").slice(0, 48)}`;
      const configuredModel = session.packet.configuredModel?.trim();
      const agentAttribution = session.packet.runtimeKind === undefined ||
          configuredModel === undefined || configuredModel.length === 0
        ? {}
        : {
            agentAttribution: {
              runtimeKind: session.packet.runtimeKind,
              configuredModel,
            },
          };
      const written = await projectMemory.writeAgentMemory({
        recordId,
        agentKey: key,
        provenance: {
          sourceKind: "derived",
          sourceRef: session.contextReceipt.receiptId,
          attemptId: session.packet.attemptId,
          contextManifestId: session.contextReceipt.receiptId,
          derivedFrom: [state.id],
        },
        content: text(body["content"], 16_384, "PROJECT_MEMORY_COMMAND_INVALID"),
        ...(body["expectedHeadVersion"] === undefined
          ? {}
          : {
              expectedHeadVersion: boundedInteger(
                body["expectedHeadVersion"],
                1,
                Number.MAX_SAFE_INTEGER,
                "PROJECT_MEMORY_COMMAND_INVALID",
              ),
            }),
        idempotencyKey: identifier(
          body["idempotencyKey"],
          "PROJECT_MEMORY_COMMAND_INVALID",
        ),
      }, {
        tenantId: state.tenantId,
        projectId: state.projectId,
        actorId: session.packet.agentId,
        actorKind: "agent",
        correlationId: session.packet.task.scope.journeyId,
        classification: [...state.classification],
        ...agentAttribution,
      });
      await reply.code(201).send({
        recordId: written.recordId,
        version: written.version,
        governance: written.governance,
        epistemic: written.epistemic,
        trust: written.trust,
        contentHash: written.contentHash,
        ...(written.report === undefined ? {} : { report: written.report }),
      });
    } catch (error) {
      throw memoryFailure(error);
    }
  });

  server.post("/agent/v1/deliberation/contributions", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (projectMemory === undefined || consultantTasks === undefined) {
      throw unavailable("AGENT_DELIBERATION_UNAVAILABLE");
    }
    const body = object(request.body, "AGENT_DELIBERATION_COMMAND_INVALID");
    rejectPeerRoutingKeys(body);
    const optional = ["inReplyTo", "sources", "citedContributions"].filter((key) => body[key] !== undefined);
    exactKeys(body, [
      "sessionId",
      "sequence",
      "kind",
      "content",
      "idempotencyKey",
      ...optional,
    ], "AGENT_DELIBERATION_COMMAND_INVALID");
    const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ??
      bridge.workingSetSession(request.orchestraAuth.subjectId);
    try {
      const state = await consultantTasks.validate(session.packet);
      requireMemoryAuthority(session, state);
      const sessionId = identifier(
        body["sessionId"],
        "AGENT_DELIBERATION_COMMAND_INVALID",
      );
      const contract = requireDeliberationAuthority(
        state.executionContract?.deliberation,
        session.packet.agentId,
        sessionId,
      );
      const sequence = boundedInteger(
        body["sequence"],
        1,
        contract.maxContributionsPerParticipant,
        "AGENT_DELIBERATION_CONTRIBUTION_LIMIT_EXCEEDED",
      );
      const contributionKind = deliberationContributionKind(body["kind"]);
      const content = text(
        body["content"],
        16_384,
        "AGENT_DELIBERATION_COMMAND_INVALID",
      );
      if (Buffer.byteLength(content, "utf8") > contract.maxContributionBytes) {
        throw invalid("AGENT_DELIBERATION_CONTENT_LIMIT_EXCEEDED");
      }
      const authority = agentMemoryAuthority(session, state);
      const inReplyTo = body["inReplyTo"] === undefined
        ? undefined
        : deliberationReplyReference(body["inReplyTo"]);
      const sources = body["sources"] === undefined ? undefined : deliberationSources(body["sources"]);
      const citedContributions = body["citedContributions"] === undefined
        ? undefined : deliberationCitations(body["citedContributions"]);
      if (contract.chatroom === undefined && (sources !== undefined || citedContributions !== undefined)) {
        throw invalid("AGENT_DELIBERATION_COMMAND_INVALID");
      }

      // Contribution limits include citation metadata, so large reference lists cannot evade the authored byte budget.
      const metadataBytes = (sources === undefined ? 0 : Buffer.byteLength(JSON.stringify(sources), "utf8")) +
        (citedContributions === undefined ? 0 : Buffer.byteLength(JSON.stringify(citedContributions), "utf8"));
      if (Buffer.byteLength(content, "utf8") + metadataBytes > contract.maxContributionBytes) {
        throw invalid("AGENT_DELIBERATION_CONTENT_LIMIT_EXCEEDED");
      }
      if (contract.chatroom !== undefined) {
        if (!clock) throw unavailable("CHATROOM_CLOCK_UNAVAILABLE");
        const prior = await projectMemory.readMemory(
          deliberationRecordId(state.projectId, sessionId, session.packet.agentId, sequence), authority);
        if (prior === undefined && Date.parse(clock.now()) >= Date.parse(contract.chatroom.deadline)) {
          throw conflict("CHATROOM_DEADLINE_REACHED");
        }
        if (sequence === 1 && inReplyTo !== undefined) throw invalid("CHATROOM_OPENING_REQUIRED");
        if (contract.chatroom.mode === "research" && sequence === 1 && (sources?.length ?? 0) === 0) {
          throw invalid("CHATROOM_RESEARCH_SOURCES_REQUIRED");
        }
        if (sequence > 1) {
          if (inReplyTo === undefined && contract.chatroom.requirePeerReply === true) {
            throw invalid("CHATROOM_PEER_REPLY_REQUIRED");
          }
          const opening = await projectMemory.readMemory(
            deliberationRecordId(state.projectId, sessionId, session.packet.agentId,
              contract.chatroom.mode === undefined ? 1 : sequence - 1), authority);
          if (opening === undefined || opening.trust === "quarantined" || decideDelivery(opening).deliver !== true) {
            throw conflict("CHATROOM_OPENING_REQUIRED");
          }
        }
        if (session.packet.agentId === contract.chatroom.summarizerAgentId &&
          (contributionKind === "synthesis" || sequence === contract.maxContributionsPerParticipant)) {
          if (contributionKind !== "synthesis" || (citedContributions?.length ?? 0) === 0) {
            throw invalid("CHATROOM_SYNTHESIS_REQUIRED");
          }
          const records = await readDeliberationRecords(contract, authority);
          const jira = await consultantTasks.project(session.packet);
          if (!chatroomSummaryReady(contract, records, jira)) throw conflict("CHATROOM_SYNTHESIS_PEERS_PENDING");
          if (!contract.participantAgentIds.every((id) => citedContributions!.some((ref) => records.some((record) =>
            record.writtenBy === id && record.recordId === ref.recordId && record.version === ref.version)))) {
            throw invalid("CHATROOM_SYNTHESIS_CITATIONS_REQUIRED");
          }
        }
      }
      for (const ref of citedContributions ?? []) {
        const cited = await projectMemory.readMemory(ref.recordId, authority);
        if (cited?.version !== ref.version || cited.deliberation?.sessionId !== sessionId ||
          cited.writtenBy === undefined || !contract.participantAgentIds.includes(cited.writtenBy) ||
          cited.trust === "quarantined" || cited.content === undefined || !decideDelivery(cited).deliver) {
          throw conflict("CHATROOM_CITATION_INVALID");
        }
      }
      if (inReplyTo !== undefined) {
        const cited = await projectMemory.readMemory(inReplyTo.recordId, authority);
        const delivery = cited === undefined ? undefined : decideDelivery(cited);
        if (
          cited === undefined ||
          cited.version !== inReplyTo.version ||
          cited.deliberation?.sessionId !== sessionId ||
          cited.writtenBy === undefined ||
          !contract.participantAgentIds.includes(cited.writtenBy) ||
          delivery?.deliver !== true ||
          cited.content === undefined
        ) throw conflict("AGENT_DELIBERATION_REPLY_INVALID");
        if (contract.chatroom !== undefined && (cited.writtenBy === session.packet.agentId || cited.trust === "quarantined")) {
          throw conflict("CHATROOM_PEER_REPLY_REQUIRED");
        }
      }
      const recordId = deliberationRecordId(
        state.projectId,
        sessionId,
        session.packet.agentId,
        sequence,
      );
      const written = await projectMemory.writeAgentMemory({
        recordId,
        provenance: {
          sourceKind: "derived",
          sourceRef: session.contextReceipt.receiptId,
          attemptId: session.packet.attemptId,
          contextManifestId: session.contextReceipt.receiptId,
          derivedFrom: [
            state.id,
            ...(inReplyTo === undefined ? [] : [inReplyTo.recordId]),
            ...(citedContributions ?? []).map((ref) => ref.recordId),
          ],
        },
        content,
        deliberation: {
          sessionId,
          kind: contributionKind,
          sequence,
          ...(inReplyTo === undefined ? {} : { inReplyTo }),
          ...(sources === undefined ? {} : { sources }),
          ...(citedContributions === undefined ? {} : { citedContributions }),
        },
        idempotencyKey: identifier(
          body["idempotencyKey"],
          "AGENT_DELIBERATION_COMMAND_INVALID",
        ),
      }, authority, contract.chatroom === undefined ? undefined : {
        sessionId: contract.sessionId, participantAgentIds: contract.participantAgentIds,
      });
      await reply.code(201).send(deliberationResponseItem(written));
    } catch (error) {
      throw deliberationFailure(error);
    }
  });

  server.post("/agent/v1/deliberation/read", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (projectMemory === undefined || consultantTasks === undefined) {
      throw unavailable("AGENT_DELIBERATION_UNAVAILABLE");
    }
    const body = object(request.body, "AGENT_DELIBERATION_COMMAND_INVALID");
    rejectPeerRoutingKeys(body);
    exactKeys(body, ["sessionId"], "AGENT_DELIBERATION_COMMAND_INVALID");
    const session = bridge.contextSession?.(request.orchestraAuth.subjectId) ??
      bridge.workingSetSession(request.orchestraAuth.subjectId);
    try {
      const state = await consultantTasks.validate(session.packet);
      requireMemoryAuthority(session, state);
      const sessionId = identifier(
        body["sessionId"],
        "AGENT_DELIBERATION_COMMAND_INVALID",
      );
      const contract = requireDeliberationAuthority(
        state.executionContract?.deliberation,
        session.packet.agentId,
        sessionId,
      );
      const authority = agentMemoryAuthority(session, state);
      const slots = contract.participantAgentIds.flatMap((agentId) =>
        Array.from(
          { length: contract.maxContributionsPerParticipant },
          (_unused, index) => ({ agentId, sequence: index + 1 }),
        )
      );
      const records = await Promise.all(slots.map(async ({ agentId, sequence }) =>
        await projectMemory.readMemory(
          deliberationRecordId(state.projectId, sessionId, agentId, sequence),
          authority,
        )
      ));
      const contributions = records.flatMap((record) => {
        if (
          record === undefined ||
          record.deliberation?.sessionId !== sessionId ||
          record.content === undefined ||
          (contract.chatroom !== undefined && record.trust === "quarantined") ||
          decideDelivery(record).deliver !== true
        ) return [];
        return [deliberationResponseItem(record)];
      }).sort((left, right) =>
        left.sequence - right.sequence || left.writtenBy.localeCompare(
          right.writtenBy,
          "en",
        )
      );
      await reply.send({
        sessionId,
        topic: contract.topic,
        maxContributionsPerParticipant:
          contract.maxContributionsPerParticipant,
        maxContributionBytes: contract.maxContributionBytes,
        participantAgentIds: [...contract.participantAgentIds],
        ...(contract.chatroom === undefined ? {} : {
          chatroom: {
            ...contract.chatroom,
            ...chatroomProgress(contract, records.filter((record): record is MemoryRecordVersion => record !== undefined),
              clock?.now() ?? contract.chatroom.deadline),
            agentId: session.packet.agentId,
            summaryReady: contract.chatroom.summarizerAgentId === undefined ? false :

              chatroomSummaryReady(contract, records.filter((record): record is MemoryRecordVersion => record !== undefined),
                await consultantTasks.project(session.packet)),
          },
        }),
        contributions,
      });
    } catch (error) {
      throw deliberationFailure(error);
    }
  });

  server.post(
    "/agent/v1/task/working-set/checkpoints",

    async (request, reply) => {
      requireAttempt(request.orchestraAuth.method);
      if (
        consultantTasks === undefined ||
        taskWorkingSets === undefined ||
        workingSetResources === undefined
      ) {
        throw unavailable("TASK_WORKING_SET_CONTINUITY_UNAVAILABLE");
      }
      const body = object(
        request.body,
        "TASK_WORKING_SET_COMMAND_INVALID",
      );
      exactKeys(body, [
        "idempotencyKey",
        "expectedSequence",
        "predecessorCheckpointId",
        "payload",
      ], "TASK_WORKING_SET_COMMAND_INVALID");
      const session = bridge.workingSetSession(
        request.orchestraAuth.subjectId,
      );
      try {
        const state = await consultantTasks.validate(session.packet);
        const jira = await consultantTasks.project(session.packet);
        const hierarchy = taskWorkingSetHierarchy(jira, state.id);
        const selectedPaths = checkpointFilePaths(body["payload"]);
        const snapshot = await workingSetResources.snapshot(
          session.workspaceRoot, session.packet, selectedPaths,
        );
        const currentReferences = compileTaskWorkingSetCurrentReferences({
          task: hierarchy.task,
          feature: hierarchy.feature,
          iteration: hierarchy.iteration,
          projectId: state.projectId,
          taskId: state.id,
          workspaceDigest: snapshot.digest,
          inputAttachments: session.packet.task.inputAttachments,
        });
        const availableReferences = [
          ...currentReferences,
          ...compileTaskWorkingSetWorkspaceFileReferences({
            files: snapshot.files ?? [],
            projectId: state.projectId,
            taskId: state.id,
          }),
        ];
        const prepared = prepareTaskCheckpoint(body["payload"], {
          taskId: state.id, attemptId: session.packet.attemptId, workspaceDigest: snapshot.digest,
          files: snapshot.files ?? [], references: availableReferences, digest: reportDigest,
        });
        const semantic = taskWorkingSetSemanticPayload(prepared.payload, {
          projectId: state.projectId,
          taskId: state.id,
          allowed: availableReferences,
          // Report the schema field only, never the rejected ID or path.
          onMissing: field => { reply.header("X-Orchestra-Checkpoint-Field", field); },
        });
        const subjectRevisions = mergeTaskWorkingSetReferences(
          currentReferences,
          taskWorkingSetSemanticReferences(semantic),
        );
        const contextHash = session.contextReceipt.receiptHash.startsWith(
            "sha256:",
          )
          ? session.contextReceipt.receiptHash
          : `sha256:${session.contextReceipt.receiptHash}`;
        const stopCondition = state.executionContract?.stopCondition;
        if (stopCondition === undefined) {
          throw conflict("TASK_WORKING_SET_STOP_CONDITION_UNAVAILABLE");
        }
        // Re-read hierarchy and workspace references after preparation to reject checkpoints built across an authority or source revision change.
        const currentState = await consultantTasks.validate(session.packet);
        const currentJira = await consultantTasks.project(session.packet);
        const currentHierarchy = taskWorkingSetHierarchy(
          currentJira,
          currentState.id,
        );
        const currentSnapshot = await workingSetResources.snapshot(
          session.workspaceRoot, session.packet, selectedPaths,
        );
        const currentReferencesAtAppend =
          compileTaskWorkingSetCurrentReferences({
          task: currentHierarchy.task,
          feature: currentHierarchy.feature,
          iteration: currentHierarchy.iteration,
          projectId: currentState.projectId,
          taskId: currentState.id,
          workspaceDigest: currentSnapshot.digest,
          inputAttachments: session.packet.task.inputAttachments,
        });
        const currentAvailableReferences = [
          ...currentReferencesAtAppend,
          ...compileTaskWorkingSetWorkspaceFileReferences({
            files: currentSnapshot.files ?? [],
            projectId: currentState.projectId,
            taskId: currentState.id,
          }),
        ];
        const currentAvailableByKey = new Map(
          currentAvailableReferences.map((reference) => [
            workingSetReferenceKey(reference),
            reference,
          ]),
        );
        const currentSemanticReferences = taskWorkingSetSemanticReferences(
          semantic,
        ).map((reference) =>
          currentAvailableByKey.get(workingSetReferenceKey(reference))
        );
        if (currentSemanticReferences.some((reference) =>
          reference === undefined
        )) {
          throw conflict("TASK_WORKING_SET_AUTHORITY_CHANGED");
        }
        const currentSubjectRevisions = mergeTaskWorkingSetReferences(
          currentReferencesAtAppend,
          currentSemanticReferences.filter(
            (reference): reference is TaskWorkingSetReference =>
              reference !== undefined,
          ),
        );
        if (
          currentState.tenantId !== state.tenantId ||
          currentState.workspaceId !== state.workspaceId ||
          currentState.projectId !== state.projectId ||
          currentState.id !== state.id ||
          currentState.version !== state.version ||
          currentState.executionContract?.stopCondition !== stopCondition ||
          currentHierarchy.iteration.id !== hierarchy.iteration.id ||
          currentHierarchy.iteration.version !== hierarchy.iteration.version ||
          currentHierarchy.feature.id !== hierarchy.feature.id ||
          currentHierarchy.feature.version !== hierarchy.feature.version ||
          JSON.stringify(currentSubjectRevisions) !==
            JSON.stringify(subjectRevisions)
        ) {
          throw conflict("TASK_WORKING_SET_AUTHORITY_CHANGED");
        }
        // The server supplies coverage, stop-condition digest and custody coordinates; agent semantics cannot overwrite them.
        const payload: TaskWorkingSetPayload = {
          ...semantic,
          inputDigest: prepared.inputDigest,
          ...(prepared.workReport ? { workReport: prepared.workReport } : {}),
          stopConditionRef:
            `stop-condition:sha256:${workingSetResources.digest(stopCondition)}`,
          compactionCoverage: {
            sourceKind: "agentTaskContextReceipt",
            fromSequence: 0,
            throughSequence: positiveInteger(body["expectedSequence"]) - 1,
            coveredSourceHash: contextHash,
            sources: subjectRevisions,
          },
        };
        const predecessor = nullableIdentifier(
          body["predecessorCheckpointId"],
          "TASK_WORKING_SET_COMMAND_INVALID",
        );
        const result = await taskWorkingSets.checkpoint({
          idempotencyKey: identifier(
            body["idempotencyKey"],
            "TASK_WORKING_SET_COMMAND_INVALID",
          ),
          expectedSequence: positiveInteger(body["expectedSequence"]),
          predecessorCheckpointId: predecessor,
          payload,
        }, {
          tenantId: currentState.tenantId,
          workspaceId: currentState.workspaceId,
          projectId: currentState.projectId,
          iterationId: currentHierarchy.iteration.id,
          iterationVersion: currentHierarchy.iteration.version,
          featureId: currentHierarchy.feature.id,
          featureVersion: currentHierarchy.feature.version,
          taskId: currentState.id,
          taskVersion: currentState.version,
          attemptId: session.packet.attemptId,
          attemptVersion: session.continuity.attemptVersion,
          assignmentGeneration: session.continuity.assignmentGeneration,
          leaseId: session.continuity.leaseId,
          leaseGeneration: session.continuity.leaseGeneration,
          fence: session.continuity.fence,
          logicalAgentId: session.packet.agentId,
          runtimeProfileId:
            session.packet.runtimeKind ?? "opaque-cli-default",
          runtimeProfileVersion: "agent-bridge-v1",
          modelProfileId:
            session.packet.configuredModel ?? "opaque-cli-default",
          modelProfileVersion: "agent-bridge-v1",
          contextReceiptId: session.contextReceipt.receiptId,
          contextReceiptHash: session.contextReceipt.receiptHash,
          classification: taskWorkingSetClassification(
            currentState.classification,
          ),
          subjectRevisions: currentSubjectRevisions,
          actor: {
            kind: "agent",
            id: session.packet.agentId,
            agentAttemptId: session.packet.attemptId,
            executorId: session.packet.executorId,
          },
          correlationId: session.packet.task.scope.journeyId,
        });
        await recordOperation({
          severity: "info",
          code: request.headers["x-orchestra-checkpoint-recovery"] === "rebased"
            ? "TASK_WORKING_SET_CHECKPOINT_REBASE_SUCCEEDED"
            : "TASK_WORKING_SET_CHECKPOINT_COMMITTED",
          subsystem: "runtime",
          stage: "checkpointRecovery",
          projectId: currentState.projectId,
          workItemId: currentState.id,
          attemptId: session.packet.attemptId,
          assignmentGeneration: String(session.continuity.assignmentGeneration),
          operationId: result.checkpoint.checkpointId,
          outcome: "succeeded",
          counters: { sequence: result.checkpoint.sequence },
        });
        await reply.code(result.recovered ? 200 : 201).send({
          checkpointId: result.checkpoint.checkpointId,
          sequence: result.checkpoint.sequence,
          checkpointManifestSha256:
            result.checkpoint.checkpointManifestSha256,
          retainedUntilUnixMs: result.checkpoint.retentionExpiresAtUnixMs,
          recovered: result.recovered,
          ...(prepared.warnings.length ? { warnings: prepared.warnings } : {}),
        });
      } catch (error) {
        const reasonCode = stableReasonCode(error, "TASK_WORKING_SET_CHECKPOINT_FAILED");
        await recordOperation({
          severity: ["TASK_WORKING_SET_PREDECESSOR_CONFLICT", "TASK_WORKING_SET_SEQUENCE_CONFLICT"].includes(reasonCode)
            ? "warning" : "error",
          code: ["TASK_WORKING_SET_PREDECESSOR_CONFLICT", "TASK_WORKING_SET_SEQUENCE_CONFLICT"].includes(reasonCode)
            ? "TASK_WORKING_SET_CHECKPOINT_CONFLICT" : "TASK_WORKING_SET_CHECKPOINT_FAILED",
          reasonCode,
          subsystem: "runtime",
          stage: "checkpointRecovery",
          projectId: session.packet.task.scope.projectId,
          workItemId: session.packet.task.workItemId,
          attemptId: session.packet.attemptId,
          assignmentGeneration: String(session.continuity.assignmentGeneration),
          operationId: session.packet.task.scope.journeyId,
          retryable: ["TASK_WORKING_SET_PREDECESSOR_CONFLICT", "TASK_WORKING_SET_SEQUENCE_CONFLICT"].includes(reasonCode),
          outcome: "failed",
        });
        throw workingSetFailure(error);
      }
    },
  );

  server.get("/agent/v1/task/working-set", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (
      consultantTasks === undefined ||
      taskWorkingSets === undefined ||
      workingSetResources === undefined
    ) {
      throw unavailable("TASK_WORKING_SET_CONTINUITY_UNAVAILABLE");
    }
    const session = bridge.workingSetSession(request.orchestraAuth.subjectId);
    let state: Awaited<ReturnType<ConsultantTaskService["validate"]>>;
    try {
      state = await consultantTasks.validate(session.packet);
    } catch (error) {
      throw consultantTaskFailure(error);
    }
    let appendAuthorityHash: string;
    try {
      const jira = await consultantTasks.project(session.packet);
      const hierarchy = taskWorkingSetHierarchy(jira, state.id);
      const snapshot = await workingSetResources.snapshot(
        session.workspaceRoot, session.packet,
      );
      const subjectRevisions = compileTaskWorkingSetCurrentReferences({
        task: hierarchy.task,
        feature: hierarchy.feature,
        iteration: hierarchy.iteration,
        projectId: state.projectId,
        taskId: state.id,
        workspaceDigest: snapshot.digest,
        inputAttachments: session.packet.task.inputAttachments,
      });
      const stopCondition = state.executionContract?.stopCondition;
      if (stopCondition === undefined) {
        throw conflict("TASK_WORKING_SET_STOP_CONDITION_UNAVAILABLE");
      }
      appendAuthorityHash = `sha256:${createHash("sha256")
        .update(JSON.stringify({
          tenantId: state.tenantId,
          workspaceId: state.workspaceId,
          projectId: state.projectId,
          taskId: state.id,
          taskVersion: state.version,
          classification: taskWorkingSetClassification(state.classification),
          stopCondition,
          iterationId: hierarchy.iteration.id,
          iterationVersion: hierarchy.iteration.version,
          featureId: hierarchy.feature.id,
          featureVersion: hierarchy.feature.version,
          subjectRevisions,
          attemptId: session.packet.attemptId,
          agentId: session.packet.agentId,
          executorId: session.packet.executorId,
          runtimeKind: session.packet.runtimeKind ?? null,
          configuredModel: session.packet.configuredModel ?? null,
          continuity: session.continuity,
          contextReceipt: session.contextReceipt,
        }), "utf8")
        .digest("hex")}`;
    } catch (error) {
      throw workingSetFailure(error);
    }
    let latest;
    try {
      latest = await taskWorkingSets.latest({
        tenantId: state.tenantId,
        projectId: state.projectId,
        taskId: state.id,
      });
    } catch (error) {
      throw workingSetFailure(error);
    }
    await reply.send({
      taskId: state.id,
      appendAuthorityHash,
      checkpoint: latest === null
        ? null
        : {
            checkpointId: latest.checkpointId,
            sequence: latest.sequence,
            checkpointManifestSha256: latest.checkpointManifestSha256,
            createdAtUnixMs: latest.createdAtUnixMs,
            retainedUntilUnixMs: latest.retentionExpiresAtUnixMs,
            semanticPayloadSha256: latest.payload.inputDigest ?? `sha256:${createHash("sha256")
              .update(canonicalize(
                taskWorkingSetAgentSemanticPayload(latest.payload),
              ), "utf8")
              .digest("hex")}`,
          },
    });
    const query = request.query as Record<string, unknown> | undefined;
    if (query?.["recovery"] === "checkpoint-conflict") {
      await recordOperation({
        severity: "info",
        code: "TASK_WORKING_SET_CHECKPOINT_REFRESHED",
        subsystem: "runtime",
        stage: "checkpointRecovery",
        projectId: state.projectId,
        workItemId: state.id,
        attemptId: session.packet.attemptId,
        assignmentGeneration: String(session.continuity.assignmentGeneration),
        operationId: session.packet.task.scope.journeyId,
        outcome: "succeeded",
        counters: { latestSequence: latest?.sequence ?? 0 },
      });
    }
  });

  server.get("/agent/v1/jira", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (consultantTasks === undefined) throw notFound();
    const packet = bridge.task(request.orchestraAuth.subjectId);
    if (packet === null) throw notFound();
    await reply.send(await consultantTasks.project(packet));
  });

  server.post("/agent/v1/corpus/search", async (request, reply) => {
    requireRead(request.orchestraAuth.method);
    if (projectCorpus === undefined || consultantTasks === undefined) {
      throw unavailable("PROJECT_CORPUS_UNAVAILABLE");
    }
    const body = object(request.body, "PROJECT_CORPUS_COMMAND_INVALID");
    exactKeys(body, ["idempotencyKey", "text", "resultLimit", "maxTokens", "sourceKinds",
      ...(body["canonicalObjectIds"] === undefined ? [] : ["canonicalObjectIds"])], "PROJECT_CORPUS_COMMAND_INVALID");
    try {
      const authority = await retrievalAuthority(request.orchestraAuth.subjectId);
      const requested = corpusSourceKinds(body["sourceKinds"]);
      let sourceKinds = requested;
      if (requested.length > 0 && requested.every(kind => kind === "projectMemory")) {
        await requireBuiltInMemory(request.orchestraCorrelationId);
      } else if ((requested.length === 0 || requested.includes("projectMemory")) &&
          await projectMemory?.externalProvider?.(request.orchestraCorrelationId) !== undefined) {
        // An empty request means all corpus sources. Preserve that scope except for externalized memory.
        sourceKinds = (requested.length === 0 ? CORPUS_SOURCE_KINDS : requested).filter(kind => kind !== "projectMemory");
      }
      const result = await projectCorpus.search({
        idempotencyKey: identifier(body["idempotencyKey"], "PROJECT_CORPUS_COMMAND_INVALID"),
        query: {
          text: text(body["text"], 2_048, "PROJECT_CORPUS_COMMAND_INVALID"),
          resultLimit: boundedInteger(body["resultLimit"], 1, 20, "PROJECT_CORPUS_COMMAND_INVALID"),
          maxTokens: boundedInteger(body["maxTokens"], 1, 16_384, "PROJECT_CORPUS_COMMAND_INVALID"),
          sourceKinds,
          ...(body["canonicalObjectIds"] === undefined ? {} : { canonicalObjectIds: corpusObjectIds(body["canonicalObjectIds"]) }),
        },
      }, authority);
      await readContext?.authority(request.orchestraAuth.subjectId);
      if (operationalDiagnostics !== undefined &&
          sourceKinds.length === 1 && sourceKinds[0] === "projectMemory") {
        await recordOperation({
          severity: "info",
          code: result.results.length === 0 ? "PROJECT_MEMORY_SEARCH_MISSED" : "PROJECT_MEMORY_SEARCH_COMPLETED",
          subsystem: "runtime",
          stage: "memoryRetrieval",
          projectId: result.projectId,
          workItemId: result.workItemId,
          attemptId: result.attemptId,
          operationId: result.operationId,
          outcome: "succeeded",
          counters: {
            results: result.results.length,
            unavailableSources: result.unavailableSources?.length ?? 0,
          },
        });
      }
      await reply.send(result);
    } catch (error) {
      throw corpusFailure(error);
    }
  });

  server.post("/agent/v1/corpus/fetch", async (request, reply) => {
    requireRead(request.orchestraAuth.method);
    if (projectCorpus === undefined || consultantTasks === undefined) {
      throw unavailable("PROJECT_CORPUS_UNAVAILABLE");
    }
    const body = object(request.body, "PROJECT_CORPUS_COMMAND_INVALID");
    exactKeys(body, ["idempotencyKey", "searchOperationId", "resultId"], "PROJECT_CORPUS_COMMAND_INVALID");
    try {
      const authority = await retrievalAuthority(request.orchestraAuth.subjectId);
      const result = await projectCorpus.fetch({
        idempotencyKey: identifier(body["idempotencyKey"], "PROJECT_CORPUS_COMMAND_INVALID"),
        searchOperationId: identifier(body["searchOperationId"], "PROJECT_CORPUS_COMMAND_INVALID"),
        resultId: identifier(body["resultId"], "PROJECT_CORPUS_COMMAND_INVALID"),
      }, authority);
      await readContext?.authority(request.orchestraAuth.subjectId);
      if (operationalDiagnostics !== undefined && result.source.sourceKind === "projectMemory") {
        await recordOperation({
          severity: "info",
          code: "PROJECT_MEMORY_FETCH_COMPLETED",
          subsystem: "runtime",
          stage: "memoryRetrieval",
          projectId: authority.projectId,
          workItemId: authority.workItemId,
          attemptId: authority.attemptId,
          operationId: result.receipt.receiptId,
          outcome: "succeeded",
          counters: { deliveredBytes: Buffer.byteLength(result.body, "utf8") },
        });
      }
      await reply.send(result);
    } catch (error) {
      throw corpusFailure(error);
    }
  });

  server.post("/agent/v1/corpus/repository-reference", async (request, reply) => {
    requireRead(request.orchestraAuth.method);
    if (projectCorpus === undefined || consultantTasks === undefined) {
      throw unavailable("PROJECT_CORPUS_UNAVAILABLE");
    }
    const body = object(request.body, "PROJECT_CORPUS_COMMAND_INVALID");
    const optional = [
      ...(body["symbol"] === undefined ? [] : ["symbol"]),
      ...(body["blobHash"] === undefined ? [] : ["blobHash"]),
    ];
    exactKeys(body, [
      "idempotencyKey", "revision", "relativePath", "startLine", "endLine", ...optional,
    ], "PROJECT_CORPUS_COMMAND_INVALID");
    try {
      const authority = await retrievalAuthority(request.orchestraAuth.subjectId);
      const result = await projectCorpus.verifyRepositoryReference({
        idempotencyKey: identifier(body["idempotencyKey"], "PROJECT_CORPUS_COMMAND_INVALID"),
        candidate: {
          kind: "repository",
          revision: objectName(body["revision"], "PROJECT_CORPUS_COMMAND_INVALID"),
          ...(body["blobHash"] === undefined
            ? {}
            : { blobHash: objectName(body["blobHash"], "PROJECT_CORPUS_COMMAND_INVALID") }),
          relativePath: text(body["relativePath"], 1_024, "PROJECT_CORPUS_COMMAND_INVALID"),
          startLine: boundedInteger(body["startLine"], 1, Number.MAX_SAFE_INTEGER, "PROJECT_CORPUS_COMMAND_INVALID"),
          endLine: boundedInteger(body["endLine"], 1, Number.MAX_SAFE_INTEGER, "PROJECT_CORPUS_COMMAND_INVALID"),
          ...(body["symbol"] === undefined
            ? {}
            : { symbol: text(body["symbol"], 512, "PROJECT_CORPUS_COMMAND_INVALID") }),
        },
      }, authority);
      await readContext?.authority(request.orchestraAuth.subjectId);
      await reply.send(result);
    } catch (error) {
      throw corpusFailure(error);
    }
  });

  server.post("/agent/v1/jira/tasks", async (request, _reply) => {
    requireAttempt(request.orchestraAuth.method);
    throw forbidden("AGENT_BRIDGE_TASK_CREATION_MANAGER_ONLY");
  });

  server.post("/agent/v1/delivery-preview/node", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (deliveryPreview === undefined) throw notFound();
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    const body = object(request.body);
    exactKeys(body, "scope" in body ? ["descriptor", "scope"] : ["descriptor"]);
    const task = previewTask(body["scope"], packet);
    try {
      const descriptor = nodeDescriptor(body["descriptor"]);
      const output = await prepareProjectOutput(projectOutputs, packet, task);
      await reply.code(202).send(
        await deliveryPreview.publishNodeWeb(
          packet.task.scope.projectId,
          descriptor,
          output?.path,
          ...(task === undefined ? [] : [task] as const),
        ),
      );
    } catch (error) {
      throw previewPublishFailure(error);
    }
  });

  server.get("/agent/v1/delivery-preview", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (deliveryPreview === undefined) throw notFound();
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    const query = object(request.query);
    exactKeys(query, "scope" in query ? ["scope"] : []);
    const task = previewTask(query["scope"], packet);
    const observed = task === undefined
      ? deliveryPreview.observe(packet.task.scope.projectId)
      : deliveryPreview.observe(packet.task.scope.projectId, task);
    const agentProjection = { ...observed };
    delete agentProjection.url;
    await reply.send(agentProjection);
  });

  server.get("/agent/v1/delivery-preview/target", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (deliveryPreview === undefined) throw notFound();
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    const query = object(request.query);
    exactKeys(query, "scope" in query ? ["sessionGeneration", "scope"] : ["sessionGeneration"]);
    const sessionGeneration = positiveInteger(Number(query["sessionGeneration"]));
    const projectId = packet.task.scope.projectId;
    const task = previewTask(query["scope"], packet);
    /** ADR-482: read the Task's own Preview when the agent asked for it, else the project's. */
    const read = () => task === undefined ? deliveryPreview.observe(projectId) : deliveryPreview.observe(projectId, task);
    let observed = read();
    // Wait only for this requested preview generation; a replaced or nonready session cannot yield a browser target.
    const deadline = Date.now() + 25_000;
    while (["preparing", "starting", "probing"].includes(observed.state) &&
        observed.sessionGeneration === sessionGeneration && Date.now() < deadline && !reply.raw.destroyed) {
      await new Promise(resolve => setTimeout(resolve, 200));
      observed = read();
    }
    if (observed.state !== "ready" || observed.sessionGeneration !== sessionGeneration) {
      throw conflict("DELIVERY_PREVIEW_TARGET_SESSION_STALE");
    }
    const outputRevision = observed.descriptor?.outputRevision;
    if (outputRevision === undefined || observed.url === undefined) {
      throw conflict("DELIVERY_PREVIEW_TARGET_OUTPUT_UNBOUND");
    }
    await reply.send({
      projectId,
      ...(task === undefined ? {} : { scope: "task" }),
      sessionGeneration,
      outputRevision,
      protocol: "playwright-mcp",
      browserEngine: "chromium",
      targetUrl: observed.url,
    });
  });

  server.post("/agent/v1/delivery-preview/static", async (request, reply) => {
    requireAttempt(request.orchestraAuth.method);
    if (deliveryPreview === undefined) throw notFound();
    const packet = bridge.executionTask(request.orchestraAuth.subjectId);
    const body = object(request.body);
    exactKeys(body, "scope" in body ? ["descriptor", "scope"] : ["descriptor"]);
    const task = previewTask(body["scope"], packet);
    try {
      const descriptor = staticDescriptor(body["descriptor"]);
      const output = await prepareProjectOutput(projectOutputs, packet, task);
      // Only the server can pair a verified Output seal with its assigned checkout.
      // No arbitrary directory, URL or checkout from a tool request can opt in.
      const sharedCheckout = packet.task.executionContract?.git?.sharedCheckout;
      const boundTask = task && output && sharedCheckout
        ? { ...task, featureBuild: { sharedCheckout, revision: output.revision } } : task;
      await reply.code(202).send(
        await deliveryPreview.publishStaticWeb(
          packet.task.scope.projectId,
          descriptor,
          output?.path,
          ...(boundTask === undefined ? [] : [boundTask] as const),
        ),
      );
    } catch (error) {
      throw previewPublishFailure(error);
    }
  });
}

/**
 * ADR-482: the agent asks for its Task's own Preview with `scope: "task"`; the Task and attempt come from its grant, never
 * from the request. No scope, or "project", is the project's Preview as before.
 */
function previewTask(value: unknown, packet: AgentBridgeTaskPacket): DeliveryPreviewTaskScope | undefined {
  if (value === undefined || value === "project") return undefined;
  if (value !== "task") throw invalid("DELIVERY_PREVIEW_SCOPE_INVALID");
  return { workItemId: packet.task.workItemId, attemptId: packet.attemptId };
}

/** Prepare the attempt’s output snapshot for preview and reject an explicitly empty staging result. */
async function prepareProjectOutput(
  projectOutputs: {
    prepareSubmission(input: {
      readonly projectId: string;
      readonly attemptId: string;
      readonly action?: "work" | "publishPreview" | "verifyPreview";
      readonly forPreview?: boolean;
      readonly previewScope?: "task";
      readonly artifactPolicy?:
        | "evidenceOnly"
        | "workspaceChanges"
        | "projectOutput";
    }): Promise<{ readonly revision: string; readonly path: string } | null>;
  } | undefined,
  packet: ReturnType<AgentBridgeService["executionTask"]>,
  task?: DeliveryPreviewTaskScope,
): Promise<{ readonly revision: string; readonly path: string } | undefined> {
  const prepared = await projectOutputs?.prepareSubmission({
    forPreview: true,
    projectId: packet.task.scope.projectId,
    attemptId: packet.attemptId,
    ...taskAction(packet),
    ...(task === undefined ? {} : { previewScope: "task" as const }),
  });
  if (prepared === null) throw new Error("PROJECT_OUTPUT_STAGING_EMPTY");
  return prepared;
}

/** Prefer the current execution contract’s action/artifact policy, falling back to the packet’s Manager task fields when absent. */
function taskAction(packet: AgentBridgeTaskPacket): {
  readonly action?: "work" | "publishPreview" | "verifyPreview";
  readonly artifactPolicy?:
    | "evidenceOnly"
    | "workspaceChanges"
    | "projectOutput";
} {
  const action = packet.task.executionContract?.action ??
    packet.task.managerTask?.action;
  const artifactPolicy = packet.task.executionContract?.artifactPolicy ??
    packet.task.managerTask?.artifactPolicy;
  return {
    ...(action === undefined ? {} : { action }),
    ...(artifactPolicy === undefined ? {} : { artifactPolicy }),
  };
}

/** Validate a static HTML entry point and translate its workspace output directory into the published output root. */
function staticDescriptor(value: unknown): StaticWebDeliveryPreviewDeclaration {
  const item = object(value);
  exactKeys(item, ["kind", "outputRoot", "entryPoint"]);
  if (
    item["kind"] !== "staticWeb" ||
    typeof item["outputRoot"] !== "string" ||
    !relativeDescriptorPath(item["outputRoot"]) ||
    typeof item["entryPoint"] !== "string" ||
    item["entryPoint"].length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9._@ -]*\.[Hh][Tt][Mm][Ll]?$/u.test(item["entryPoint"])
  ) {
    throw invalid();
  }
  return {
    kind: "staticWeb",
    outputRoot: projectOutputRelativePath(item["outputRoot"]),
    entryPoint: item["entryPoint"],
  };
}

/** Validate the declared package script and local preview routes, requiring a package root under the attempt’s output directory. */
function nodeDescriptor(value: unknown): NodeWebDeliveryPreviewDeclaration {
  const item = object(value);
  exactKeys(item, [
    "kind",
    "packageRoot",
    "packageScript",
    "initialRoute",
    "readinessPath",
    "expectedStatusClass",
  ]);
  if (
    item["kind"] !== "nodeWeb" ||
    typeof item["packageRoot"] !== "string" ||
    !relativeDescriptorPath(item["packageRoot"]) ||
    typeof item["packageScript"] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/u.test(item["packageScript"]) ||
    typeof item["initialRoute"] !== "string" ||
    !descriptorRoute(item["initialRoute"]) ||
    typeof item["readinessPath"] !== "string" ||
    !descriptorRoute(item["readinessPath"]) ||
    (item["expectedStatusClass"] !== 2 && item["expectedStatusClass"] !== 3)
  ) {
    throw invalid();
  }
  return {
    kind: "nodeWeb",
    packageRoot: projectOutputRelativePath(item["packageRoot"]),
    packageScript: item["packageScript"],
    initialRoute: item["initialRoute"],
    readinessPath: item["readinessPath"],
    expectedStatusClass: item["expectedStatusClass"],
  };
}

/** Translate output/ paths into snapshot-relative paths and reject unbound workspace directories. */
function projectOutputRelativePath(workspacePath: string): string {
  if (workspacePath === "output") return ".";
  if (workspacePath.startsWith("output/")) {
    return workspacePath.slice("output/".length);
  }
  throw invalid("DELIVERY_PREVIEW_OUTPUT_BINDING_REQUIRED");
}

/** Allow only bounded relative directory segments before enforcing the separate output-root binding. */
function relativeDescriptorPath(value: string): boolean {
  return value === "." ||
    (value.length <= 256 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      value.split("/").every((segment) =>
        segment !== "" && segment !== "." && segment !== ".." &&
        /^[A-Za-z0-9._@-]+$/u.test(segment)
      ));
}

/** Reject external authority prefixes, query/fragment parts, backslashes and dot segments in preview routes. */
function descriptorRoute(value: string): boolean {
  return value.length > 0 && value.length <= 512 && value.startsWith("/") &&
    !value.startsWith("//") && !value.includes("\\") &&
    !value.includes("?") && !value.includes("#") &&
    !value.split("/").some((segment) => segment === "." || segment === "..");
}

/** Require the Task's checkpoint scope: the Task itself (ADR-267, ADR-270). */
function taskWorkingSetHierarchy(
  jira: ProjectJiraProjection,
  taskId: string,
): NonNullable<ReturnType<typeof taskCheckpointScope>> {
  const scope = taskCheckpointScope(jira, taskId);
  if (scope === undefined) throw conflict("TASK_WORKING_SET_HIERARCHY_UNAVAILABLE");
  return scope;
}

type SemanticTaskWorkingSetPayload = Omit<
  TaskWorkingSetPayload,
  "stopConditionRef" | "compactionCoverage"
>;

/** Project agent-authored checkpoint semantics with compact reference IDs, excluding server-owned coverage and revision metadata from the fallback semantic hash. */
function taskWorkingSetAgentSemanticPayload(
  payload: TaskWorkingSetPayload,
): CanonicalValue {

  const reference = ({
    referenceKind,
    referenceId,
  }: TaskWorkingSetReference): CanonicalValue => ({
    referenceKind,
    referenceId,
  });
  return {
    workUnits: payload.workUnits.map((unit) => ({
      workUnitId: unit.workUnitId,
      workKind: unit.workKind,
      label: unit.label,
      status: unit.status,
      subject: reference(unit.subject),
      evidence: unit.evidence.map(reference),
    })),
    observations: payload.observations.map((observation) => ({
      observationId: observation.observationId,
      standing: observation.standing,
      summary: observation.summary,
      subjects: observation.subjects.map(reference),
      evidence: observation.evidence.map(reference),
    })),
    verifications: payload.verifications.map((verification) => ({
      verificationId: verification.verificationId,
      checkKind: verification.checkKind,
      outcome: verification.outcome,
      receipt: verification.receipt === null
        ? null
        : reference(verification.receipt),
      limitations: verification.limitations,
    })),
    unresolvedItems: payload.unresolvedItems.map((item) => ({
      unresolvedItemId: item.unresolvedItemId,
      kind: item.kind,
      summary: item.summary,
      subjects: item.subjects.map(reference),
      evidence: item.evidence.map(reference),
    })),
    changedResources: payload.changedResources.map((change) => ({
      disposition: change.disposition,
      resource: reference(change.resource),
    })),
    nextAction: payload.nextAction,
  };
}

/** Collect every referenced work subject, evidence item, verification receipt and changed resource for checkpoint binding. */
function taskWorkingSetSemanticReferences(
  payload: SemanticTaskWorkingSetPayload,
): TaskWorkingSetReference[] {
  return [
    ...payload.workUnits.flatMap(({ subject, evidence }) =>
      [subject, ...evidence]
    ),
    ...payload.observations.flatMap(({ subjects, evidence }) =>
      [...subjects, ...evidence]
    ),
    ...payload.verifications.flatMap(({ receipt }) =>
      receipt === null ? [] : [receipt]
    ),
    ...payload.unresolvedItems.flatMap(({ subjects, evidence }) =>
      [...subjects, ...evidence]
    ),
    ...payload.changedResources.map(({ resource }) => resource),
  ];
}

/** Deduplicate by reference kind/ID with later sets taking precedence, then sort for deterministic revision comparisons. */
function mergeTaskWorkingSetReferences(
  ...sets: readonly (readonly TaskWorkingSetReference[])[]
): TaskWorkingSetReference[] {
  const references = new Map<string, TaskWorkingSetReference>();
  for (const reference of sets.flat()) {
    references.set(workingSetReferenceKey(reference), reference);
  }
  return [...references.values()].sort((left, right) =>
    [workingSetReferenceKey(left), left.revision].join("\u0000").localeCompare(
      [workingSetReferenceKey(right), right.revision].join("\u0000"),
    )
  );
}

/** Validate bounded agent checkpoint sections and replace compact references with currently authorized server-supplied coordinates. */
function taskWorkingSetSemanticPayload(
  value: unknown,
  scope: {
    readonly projectId: string;
    readonly taskId: string;
    readonly allowed: readonly TaskWorkingSetReference[];
    readonly onMissing: (field: string) => void;
  },
): SemanticTaskWorkingSetPayload {
  const body = object(value, "TASK_WORKING_SET_PAYLOAD_INVALID");
  exactKeys(body, [
    "workUnits",
    "observations",
    "verifications",
    "unresolvedItems",
    "changedResources",
    "nextAction",
  ], "TASK_WORKING_SET_PAYLOAD_INVALID");
  const allowed = new Map(scope.allowed.map((reference) => [
    workingSetReferenceKey(reference),
    reference,
  ]));

  /** Resolve a compact reference only from the current allowlist; agents cannot provide their own revision or scope metadata. */
  const reference = (candidate: unknown, field: string): TaskWorkingSetReference => {
    const compact = compactWorkingSetReference(candidate);
    const authorized = allowed.get(workingSetReferenceKey(compact));
    if (authorized === undefined) {
      scope.onMissing(field);
      throw forbidden("TASK_WORKING_SET_REFERENCE_UNAUTHORIZED");
    }
    return structuredClone(authorized);
  };

  /** Bound each evidence/subject list before resolving every reference through the allowlist. */
  const references = (candidate: unknown, field: string) =>
    boundedArray(candidate, 64, "TASK_WORKING_SET_REFERENCE_INVALID")
      .map(value => reference(value, field));
  const workUnits = boundedArray(
    body["workUnits"],
    128,
    "TASK_WORKING_SET_PAYLOAD_INVALID",
    true,
  ).map((candidate, index) => {
    const item = object(candidate, "TASK_WORKING_SET_PAYLOAD_INVALID");
    exactKeys(item, [
      "workUnitId", "workKind", "label", "status", "subject", "evidence",
    ], "TASK_WORKING_SET_PAYLOAD_INVALID");
    const status = item["status"];
    if (!(["completed", "active", "pending", "skipped"] as const).includes(
      status as never,
    )) throw invalid("TASK_WORKING_SET_PAYLOAD_INVALID");
    return {
      workUnitId: identifier(item["workUnitId"], "TASK_WORKING_SET_PAYLOAD_INVALID"),
      workKind: boundedCoordinate(item["workKind"]),
      label: text(item["label"], 4_096, "TASK_WORKING_SET_PAYLOAD_INVALID"),
      status: status as "completed" | "active" | "pending" | "skipped",
      subject: reference(item["subject"], `workUnits[${index}].subject`),
      evidence: references(item["evidence"], `workUnits[${index}].evidence`),
    };
  });
  const observations = boundedArray(
    body["observations"], 128, "TASK_WORKING_SET_PAYLOAD_INVALID",
  ).map((candidate, index) => {
    const item = object(candidate, "TASK_WORKING_SET_PAYLOAD_INVALID");
    exactKeys(item, ["observationId", "standing", "summary", "subjects", "evidence"],
      "TASK_WORKING_SET_PAYLOAD_INVALID");
    if (item["standing"] !== "observation" &&
      item["standing"] !== "provisionalConclusion") {
      throw invalid("TASK_WORKING_SET_PAYLOAD_INVALID");
    }
    return {
      observationId: identifier(item["observationId"], "TASK_WORKING_SET_PAYLOAD_INVALID"),
      standing: item["standing"] as "observation" | "provisionalConclusion",
      summary: text(item["summary"], 4_096, "TASK_WORKING_SET_PAYLOAD_INVALID"),
      subjects: references(item["subjects"], `observations[${index}].subjects`),
      evidence: references(item["evidence"], `observations[${index}].evidence`),
    };
  });
  const verifications = boundedArray(
    body["verifications"], 128, "TASK_WORKING_SET_PAYLOAD_INVALID",
  ).map((candidate, index) => {
    const item = object(candidate, "TASK_WORKING_SET_PAYLOAD_INVALID");
    exactKeys(item, ["verificationId", "checkKind", "outcome", "receipt", "limitations"],
      "TASK_WORKING_SET_PAYLOAD_INVALID");
    const outcome = item["outcome"];
    if (!(["passed", "failed", "inconclusive", "notRun"] as const).includes(
      outcome as never,
    )) throw invalid("TASK_WORKING_SET_PAYLOAD_INVALID");
    return {
      verificationId: identifier(item["verificationId"], "TASK_WORKING_SET_PAYLOAD_INVALID"),
      checkKind: boundedCoordinate(item["checkKind"]),
      outcome: outcome as "passed" | "failed" | "inconclusive" | "notRun",
      receipt: item["receipt"] === null ? null : reference(item["receipt"], `verifications[${index}].receipt`),
      limitations: boundedArray(
        item["limitations"], 64, "TASK_WORKING_SET_PAYLOAD_INVALID",
      ).map((limitation) =>
        text(limitation, 4_096, "TASK_WORKING_SET_PAYLOAD_INVALID")
      ),
    };
  });
  const unresolvedItems = boundedArray(
    body["unresolvedItems"], 128, "TASK_WORKING_SET_PAYLOAD_INVALID",
  ).map((candidate, index) => {
    const item = object(candidate, "TASK_WORKING_SET_PAYLOAD_INVALID");
    exactKeys(item, ["unresolvedItemId", "kind", "summary", "subjects", "evidence"],
      "TASK_WORKING_SET_PAYLOAD_INVALID");
    const kind = item["kind"];
    if (!(["question", "blocker", "uncertainty", "unknownSideEffect"] as const)
      .includes(kind as never)) throw invalid("TASK_WORKING_SET_PAYLOAD_INVALID");
    return {
      unresolvedItemId: identifier(item["unresolvedItemId"], "TASK_WORKING_SET_PAYLOAD_INVALID"),
      kind: kind as "question" | "blocker" | "uncertainty" | "unknownSideEffect",
      summary: text(item["summary"], 4_096, "TASK_WORKING_SET_PAYLOAD_INVALID"),
      subjects: references(item["subjects"], `unresolvedItems[${index}].subjects`),
      evidence: references(item["evidence"], `unresolvedItems[${index}].evidence`),
    };
  });
  const changedResources = boundedArray(
    body["changedResources"], 128, "TASK_WORKING_SET_PAYLOAD_INVALID",
  ).map((candidate, index) => {
    const item = object(candidate, "TASK_WORKING_SET_PAYLOAD_INVALID");
    exactKeys(item, ["disposition", "resource"], "TASK_WORKING_SET_PAYLOAD_INVALID");
    if (item["disposition"] !== "produced" && item["disposition"] !== "changed") {
      throw invalid("TASK_WORKING_SET_PAYLOAD_INVALID");
    }
    return {
      disposition: item["disposition"] as "produced" | "changed",
      resource: reference(item["resource"], `changedResources[${index}].resource`),
    };
  });
  return {
    workUnits,
    observations,
    verifications,
    unresolvedItems,
    changedResources,
    nextAction: text(body["nextAction"], 4_096, "TASK_WORKING_SET_PAYLOAD_INVALID"),
  };
}

/** Enforce section/list limits and optionally require at least one entry. */
function boundedArray(
  value: unknown,
  maximum: number,
  reasonCode: string,
  requireOne = false,
): unknown[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    (requireOne && value.length === 0)
  ) throw invalid(reasonCode);
  return value;
}

/** Bound checkpoint reference text and reject NUL or line breaks before composing reference keys. */
function boundedCoordinate(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1_024 ||
    /[\u0000\r\n]/u.test(value)
  ) throw invalid("TASK_WORKING_SET_REFERENCE_INVALID");
  return value;
}

/** Use the same workspace-relative spelling for file capture and subsequent authorization. */
function compactWorkingSetReference(candidate: unknown) {
  const compact = object(candidate, "TASK_WORKING_SET_REFERENCE_INVALID");
  exactKeys(compact, ["referenceKind", "referenceId"], "TASK_WORKING_SET_REFERENCE_INVALID");
  const referenceKind = boundedCoordinate(compact["referenceKind"]);
  const referenceId = boundedCoordinate(compact["referenceId"]);
  return { referenceKind, referenceId: referenceKind === "file" ? taskReportPath(referenceId) : referenceId };
}

/** Key a reference by kind and identity independently of its current revision. */
function workingSetReferenceKey(reference: Pick<TaskWorkingSetReference, "referenceKind" | "referenceId">): string {
  return [reference.referenceKind, reference.referenceId]
    .join("\0");
}

/** Preserve an explicit null predecessor for the initial checkpoint; validate nonnull IDs. */
function nullableIdentifier(value: unknown, reasonCode: string): string | null {
  return value === null ? null : identifier(value, reasonCode);
}

/** Admit the currently supported internal checkpoint classification only when present on the Task. */
function taskWorkingSetClassification(
  classifications: readonly string[],
): string {
  if (!classifications.includes("internal")) {
    throw conflict("TASK_WORKING_SET_CLASSIFICATION_UNAVAILABLE");
  }
  return "internal";
}

/** Hide execution-only routes from callers without attempt authentication. */
function requireAttempt(method: string): void {
  if (method !== "agentAttempt") throw notFound();
}

/** Permit read-context credentials as well as execution attempts on explicitly shared retrieval routes. */
function requireRead(method: string): void {
  if (method !== "agentRead") requireAttempt(method);
}

/** Accept only the bridge’s typed update vocabulary; prose cannot select a terminal state. */
function kind(
  value: unknown,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): AgentTaskUpdateKind {
  if (
    value !== "progress" &&
    value !== "blocked" &&
    value !== "question" &&
    value !== "proposal" &&
    value !== "submission"
  ) {
    throw invalid(reasonCode);
  }
  return value;
}

/** Bound an optional report text list after the caller has established its presence. */
function optionalTextArray(
  value: unknown,
  maxItems: number,
  maxText: number,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw invalid(reasonCode);
  }
  return value.map((entry) => text(entry, maxText, reasonCode));
}

/** Bound artifact/check/evidence reference arrays without treating their syntax as proof of authorization. */
function refs(
  value: unknown,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): string[] {
  if (!Array.isArray(value) || value.length > 64) throw invalid(reasonCode);
  return value.map((entry) => {
    if (
      typeof entry !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(entry)
    ) {
      throw invalid(reasonCode);
    }
    return entry;
  });
}

/** Require an object request envelope while preserving the operation-specific validation code. */
function object(
  value: unknown,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(reasonCode);
  }
  return value as Record<string, unknown>;
}

/** Reject missing or extra fields in each bridge operation’s admitted wire shape. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid(reasonCode);
  }
}

const PEER_ROUTING_KEYS = new Set([
  "recipient",
  "recipientAgentId",
  "targetAgentId",
  "peerAgentId",
  "assignee",
  "delegateTo",
  "wakeAgentId",
  "scheduleAgentId",
  "addressedAgentId",
]);

/** Reject explicit peer-routing fields instead of interpreting them as collaboration or assignment authority. */
function rejectPeerRoutingKeys(value: Record<string, unknown>): void {
  if (Object.keys(value).some((key) => PEER_ROUTING_KEYS.has(key))) {
    throw forbidden("AGENT_PEER_COMMUNICATION_PROHIBITED");
  }
}

/** Validate bounded Task, session, record and replay identifiers using the caller’s reason code. */
function identifier(
  value: unknown,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid(reasonCode);
  }
  return value;
}

/** Require a positive safe checkpoint sequence or preview session generation. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw invalid();
  return value as number;
}

/** Validate safe integer limits for corpus pages, versions and deliberation slots. */
function boundedInteger(value: unknown, minimum: number, maximum: number, reasonCode: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw invalid(reasonCode);
  }
  return value as number;
}

const CORPUS_SOURCE_KINDS: readonly CorpusSourceKind[] = [
  "projectContext", "projectMemory", "requirementSet", "plan", "jira", "evidence", "artifact",
  "attachment", "repository", "browserCapture", "pdf", "serenaReference",
];

/** Restrict requested retrieval lanes to known source kinds and bound the list length. */
function corpusSourceKinds(value: unknown): CorpusSourceKind[] {
  if (!Array.isArray(value) || value.length > CORPUS_SOURCE_KINDS.length) {
    throw invalid("PROJECT_CORPUS_COMMAND_INVALID");
  }
  return value.map((entry) => {
    if (!CORPUS_SOURCE_KINDS.includes(entry)) throw invalid("PROJECT_CORPUS_COMMAND_INVALID");
    return entry as CorpusSourceKind;
  });
}

/** Require one to twenty bounded canonical object selectors for narrowed corpus searches. */
function corpusObjectIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20 ||
      value.some((id) => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(id))) {
    throw invalid("PROJECT_CORPUS_COMMAND_INVALID");
  }
  return value as string[];
}

/** Bind retrieval to the validated active Task, root context receipt, classifications and destination runtime/model digest. */
function corpusAuthority(
  session: ReturnType<AgentBridgeService["contextSession"]>,
  state: Awaited<ReturnType<ConsultantTaskService["validate"]>>,
): import("../application/index.js").ProjectCorpusAuthority {
  if (
    state.tenantId !== session.packet.task.scope.tenantId ||
    state.projectId !== session.packet.task.scope.projectId ||
    state.id !== session.packet.task.workItemId ||
    // validate() already checks exact assignment and permits only harmless overlays/reports.
    state.version < session.packet.task.workItemVersion ||
    state.lifecycle !== "IN_PROGRESS"
  ) throw conflict("PROJECT_CORPUS_AUTHORITY_CHANGED");
  // ADR-283: a local findings Task has no Git checkout; only that read-in-place
  // contract reads the bound project instead of its plain Task/attachment workspace.
  const contract = state.executionContract;
  const readsProject = contract?.action === "work" && contract.artifactPolicy === "evidenceOnly" &&
    contract.git === undefined && contract.remoteExecution === undefined &&
    contract.reviewTask === undefined && contract.deliberation === undefined;
  const modelDigest = createHash("sha256")
    .update(session.packet.configuredModel ?? "opaque")
    .digest("hex")
    .slice(0, 32);
  return {
    tenantId: state.tenantId,
    projectId: state.projectId,
    workItemId: state.id,
    logicalAgentId: session.packet.agentId,
    attemptId: session.packet.attemptId,
    classifications: [...state.classification],
    ...(readsProject ? { repositoryScope: "project" as const,
      ...(session.packet.task.findingsSources?.length ? { findingsSources: session.packet.task.findingsSources } : {}) } : {}),
    ...(session.workspaceRoot === undefined ? {} : { workspaceRoot: session.workspaceRoot }),
    inputAttachments: session.packet.task.inputAttachments ?? [],
    rootContextReceiptId: session.contextReceipt.receiptId,
    rootContextReceiptHash: session.contextReceipt.receiptHash,
    destination: `runtime:${session.packet.runtimeKind ?? "opaque"}:model:${modelDigest}`,
    correlationId: session.packet.task.scope.journeyId,
    actor: {
      id: session.packet.agentId,
      agentAttemptId: session.packet.attemptId,
      executorId: session.packet.executorId,
    },
  };
}

/** Require the validated session to still name the same active Task and project before memory access. */
function requireMemoryAuthority(
  session: ReturnType<AgentBridgeService["contextSession"]>,
  state: Awaited<ReturnType<ConsultantTaskService["validate"]>>,
): void {
  if (
    state.tenantId !== session.packet.task.scope.tenantId ||
    state.projectId !== session.packet.task.scope.projectId ||
    state.id !== session.packet.task.workItemId ||
    // validate() already checks exact assignment and permits only harmless overlays/reports.
    state.version < session.packet.task.workItemVersion ||
    state.lifecycle !== "IN_PROGRESS"
  ) throw conflict("PROJECT_MEMORY_AUTHORITY_CHANGED");
}

/** ADR-389: a subagent designs only while the validated session still names its own Task, in progress, in this project. */
function requireDesignAuthority(
  session: ReturnType<AgentBridgeService["contextSession"]>,
  state: Awaited<ReturnType<ConsultantTaskService["validate"]>>,
): void {
  if (
    state.tenantId !== session.packet.task.scope.tenantId ||
    state.projectId !== session.packet.task.scope.projectId ||
    state.id !== session.packet.task.workItemId ||
    state.lifecycle !== "IN_PROGRESS"
  ) throw conflict("PROJECT_DESIGN_AUTHORITY_CHANGED");
}

/** Require the exact authored session and participant membership; presence in a project alone grants no deliberation slot. */
function requireDeliberationAuthority(
  contract: AgentDeliberationContract | undefined,
  agentId: string,
  sessionId: string,
): AgentDeliberationContract {
  if (
    contract === undefined ||
    contract.sessionId !== sessionId ||
    !contract.participantAgentIds.includes(agentId)
  ) throw forbidden("AGENT_DELIBERATION_NOT_AUTHORIZED");
  return contract;
}

/** Restrict contributions to fact, question, counterclaim, evidence or synthesis. */
function deliberationContributionKind(
  value: unknown,
): AgentDeliberationContributionKind {
  if (!("fact question counterclaim evidence synthesis".split(" ") as string[])
    .includes(String(value))) {
    throw invalid("AGENT_DELIBERATION_COMMAND_INVALID");
  }
  return value as AgentDeliberationContributionKind;
}

/** Parse an exact memory record/version citation; the route separately checks visibility and session membership. */
function deliberationReplyReference(value: unknown): {
  readonly recordId: string;
  readonly version: number;
} {
  const reference = object(value, "AGENT_DELIBERATION_COMMAND_INVALID");
  exactKeys(
    reference,
    ["recordId", "version"],
    "AGENT_DELIBERATION_COMMAND_INVALID",
  );
  return {
    recordId: identifier(
      reference["recordId"],
      "AGENT_DELIBERATION_COMMAND_INVALID",
    ),
    version: boundedInteger(
      reference["version"],
      1,
      Number.MAX_SAFE_INTEGER,
      "AGENT_DELIBERATION_COMMAND_INVALID",
    ),
  };
}

/** Derive a stable contribution slot from project, session, author and sequence, preserving identity across retries. */
function deliberationRecordId(
  projectId: string,
  sessionId: string,
  agentId: string,
  sequence: number,
): string {
  return `deliberation:${createHash("sha256")
    .update(`${projectId}\u0000${sessionId}\u0000${agentId}\u0000${sequence}`, "utf8")
    .digest("hex").slice(0, 48)}`;
}

/** Carry validated Task scope and agent attribution into memory operations without deriving any new permission. */
function agentMemoryAuthority(
  session: ReturnType<AgentBridgeService["contextSession"]>,
  state: Awaited<ReturnType<ConsultantTaskService["validate"]>>,
): import("../application/index.js").CollaborationAuthority {
  const configuredModel = session.packet.configuredModel?.trim();
  return {
    tenantId: state.tenantId,
    projectId: state.projectId,
    actorId: session.packet.agentId,
    actorKind: "agent",
    correlationId: session.packet.task.scope.journeyId,
    classification: [...state.classification],
    ...(session.packet.runtimeKind === undefined ||
        configuredModel === undefined || configuredModel.length === 0
      ? {}
      : {
          agentAttribution: {
            runtimeKind: session.packet.runtimeKind,
            configuredModel,
          },
        }),
  };
}

/** Project an already-selected contribution with its provenance/trust metadata and copied citation fields. */
function deliberationResponseItem(record: MemoryRecordVersion): {
  readonly recordId: string;
  readonly version: number;
  readonly sessionId: string;
  readonly kind: AgentDeliberationContributionKind;
  readonly sequence: number;
  readonly writtenBy: string;
  readonly content: string;
  readonly contentHash: string;
  readonly governance: string;
  readonly epistemic: string;
  readonly trust: string;
  readonly inReplyTo?: { readonly recordId: string; readonly version: number };
  readonly sources?: readonly { readonly title: string; readonly ref: string }[];
  readonly citedContributions?: readonly { readonly recordId: string; readonly version: number }[];
} {
  if (
    record.deliberation === undefined ||
    record.writtenBy === undefined ||
    record.content === undefined
  ) throw new Error("AGENT_DELIBERATION_RECORD_INVALID");
  return {
    recordId: record.recordId,
    version: record.version,
    sessionId: record.deliberation.sessionId,
    kind: record.deliberation.kind,
    sequence: record.deliberation.sequence,
    writtenBy: record.writtenBy,
    content: record.content,
    contentHash: record.contentHash,
    governance: record.governance,
    epistemic: record.epistemic,
    trust: record.trust,
    ...(record.deliberation.inReplyTo === undefined
      ? {}
      : { inReplyTo: structuredClone(record.deliberation.inReplyTo) }),
    ...(record.deliberation.sources === undefined ? {} : { sources: structuredClone(record.deliberation.sources) }),
    ...(record.deliberation.citedContributions === undefined ? {} : { citedContributions: structuredClone(record.deliberation.citedContributions) }),
  };
}

/** Bound source labels/references and reject control characters, unsafe schemes and credentials embedded in HTTP URLs. */
function deliberationSources(value: unknown): { title: string; ref: string }[] {
  if (!Array.isArray(value) || value.length > 8) throw invalid("CHATROOM_SOURCE_INVALID");
  return value.map((entry: unknown) => {
    const source = object(entry, "CHATROOM_SOURCE_INVALID");
    exactKeys(source, ["title", "ref"], "CHATROOM_SOURCE_INVALID");
    const title = text(source.title, 160, "CHATROOM_SOURCE_INVALID");
    const ref = text(source.ref, 1_024, "CHATROOM_SOURCE_INVALID");
    if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(title + ref) ||
      /^(?:javascript|data|file|vbscript):/iu.test(ref)) throw invalid("CHATROOM_SOURCE_INVALID");
    if (/^https?:/iu.test(ref)) {
      let url;
      try { url = new URL(ref); } catch { throw invalid("CHATROOM_SOURCE_INVALID"); }
      if (url.username || url.password) throw invalid("CHATROOM_SOURCE_INVALID");
    }
    return { title, ref };
  });
}

/** Bound versioned citations and reject duplicate record IDs before session-specific validation. */
function deliberationCitations(value: unknown): { recordId: string; version: number }[] {
  if (!Array.isArray(value) || value.length > 16) throw invalid("CHATROOM_CITATION_INVALID");
  const refs = value.map(deliberationReplyReference);
  if (new Set(refs.map((ref) => ref.recordId)).size !== refs.length) throw invalid("CHATROOM_CITATION_INVALID");
  return refs;
}

/** A synthesis may observe submitted peers without asking the Manager to accept each turn. */
function chatroomSummaryReady(contract: AgentDeliberationContract, records: readonly MemoryRecordVersion[], jira: ProjectJiraProjection): boolean {
  return contract.participantAgentIds.filter((id) => id !== contract.chatroom?.summarizerAgentId).every((id) =>
    records.some((record) => record.writtenBy === id && record.deliberation?.sessionId === contract.sessionId &&
      record.deliberation.sequence === contract.maxContributionsPerParticipant && record.trust !== "quarantined" &&
      record.content !== undefined && decideDelivery(record).deliver) ||
    jira.items.some((item) => item.level === "task" && item.assignedTo?.id === id &&
      item.executionContract?.deliberation?.sessionId === contract.sessionId &&
      ["VERIFYING", "RESOLVED", "CLOSED", "CANCELLED"].includes(item.state)));
}

/**
 * A resolved Git object name, never revision syntax.
 *
 * `<revision>:<path>` reaches `git rev-parse` as one argument, so an unbounded revision
 * admits the whole revision grammar -- `:0` alone selects the mutable index rather than
 * the pinned commit the citation claims (ADR-121, NFR-SEC-001).
 */
function objectName(
  value: unknown,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): string {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)) {
    throw invalid(reasonCode);
  }
  return value;
}

/** Preserve authored text after enforcing a nonempty length bound and rejecting NUL. */
function text(
  value: unknown,
  max: number,
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw invalid(reasonCode);
  }
  return value;
}

/** Attach HTTP 400 and the operation’s stable malformed-request code. */
function invalid(
  reasonCode = "AGENT_BRIDGE_REQUEST_INVALID",
): Error {
  return Object.assign(new Error(reasonCode), {
    statusCode: 400,
    orchestraReasonCode: reasonCode,
  });
}

/** Return a typed authority rejection rather than a generic runtime failure. */
function forbidden(reasonCode: string): Error {
  return Object.assign(new Error(reasonCode), {
    statusCode: 403,
    orchestraReasonCode: reasonCode,
  });
}

/** Conceal unavailable bridge resources and unsupported authentication methods. */
function notFound(): Error {
  return Object.assign(new Error("AGENT_BRIDGE_NOT_FOUND"), {
    statusCode: 404,
  });
}

/** Return the actual stale-state or concurrency condition to the invoking agent. */
function conflict(code: string): Error {
  return Object.assign(new Error(code), {
    statusCode: 409,
    orchestraReasonCode: code,
  });
}

/** Expose an unavailable capability with its stable reason code; this does not authorize an automatic effect retry. */
function unavailable(code: string): Error {
  return Object.assign(new Error(code), {
    statusCode: 503,
    orchestraReasonCode: code,
  });
}

const PREVIEW_REQUEST_FAILURES = new Set([
  "DELIVERY_PREVIEW_DESCRIPTOR_INVALID",
  "DELIVERY_PREVIEW_ENTRYPOINT_MISSING",
  "DELIVERY_PREVIEW_ENTRYPOINT_AMBIGUOUS",
  "DELIVERY_PREVIEW_DISCOVERY_LIMIT_EXCEEDED",
  "DELIVERY_PREVIEW_FILE_MISSING",
  "DELIVERY_PREVIEW_PACKAGE_MANIFEST_INVALID",
  "DELIVERY_PREVIEW_PACKAGE_ROOT_INVALID",
  "DELIVERY_PREVIEW_PACKAGE_SCRIPT_UNDECLARED",
  "DELIVERY_PREVIEW_OUTPUT_BINDING_REQUIRED",
  "DELIVERY_PREVIEW_PATH_ESCAPE",
  "DELIVERY_PREVIEW_PROJECT_INVALID",
]);

/** Preserve typed transport errors and separate known descriptor mistakes from preview startup unavailability. */
function previewPublishFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  const reasonCode = stableReasonCode(
    error,
    "DELIVERY_PREVIEW_START_FAILED",
  );
  return PREVIEW_REQUEST_FAILURES.has(reasonCode)
    ? invalid(reasonCode)
    : unavailable(reasonCode);
}

/** Preserve typed failures; classify malformed reports separately from remaining Task command conflicts. */
function consultantTaskFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  const reasonCode = stableReasonCode(error, "CONSULTANT_TASK_COMMAND_FAILED");
  if (reasonCode === "CONSULTANT_TASK_COMMAND_INVALID" || reasonCode === "TASK_WORK_REPORT_INVALID" ||
    reasonCode === "TASK_REPORT_PATH_OUTSIDE_WORKSPACE") {
    return invalid(reasonCode);
  }
  return conflict(reasonCode);
}

/** Map checkpoint payload errors, changed resources and storage failures into distinct request/conflict/unavailable responses. */
function workingSetFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  const reasonCode = stableReasonCode(
    error,
    error instanceof Error && error.name === "TaskWorkingSetInvariantError"
      ? "TASK_WORKING_SET_PAYLOAD_INVALID"
      : "TASK_WORKING_SET_CHECKPOINT_FAILED",
  );
  if (
    reasonCode === "TASK_REPORT_PATH_OUTSIDE_WORKSPACE" ||
    reasonCode.endsWith("_INVALID") ||
    reasonCode === "TASK_WORKING_SET_PAYLOAD_INVALID"
  ) return invalid(reasonCode);
  if (
    /^TASK_REPORT_FILE_[0-9]+_NOT_FOUND$/u.test(reasonCode) ||
    reasonCode.endsWith("_CONFLICT") ||
    reasonCode.endsWith("_UNAVAILABLE")
  ) return conflict(reasonCode);
  return unavailable(reasonCode);
}

/** Preserve transport codes and map corpus validation or concurrency failures before the unavailable fallback. */
function corpusFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  const reasonCode = stableReasonCode(error, "PROJECT_CORPUS_UNAVAILABLE");
  if (error instanceof Error && error.name === "ProjectCorpusInvariantError") {
    return invalid("PROJECT_CORPUS_COMMAND_INVALID");
  }
  if (error instanceof Error && error.name === "ProjectCorpusConflictError") {
    return conflict(reasonCode);
  }
  return unavailable(reasonCode);
}

/** Preserve memory authority, version, replay and provenance failures instead of masking them as provider errors. */
function memoryFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  if (error instanceof Error && error.name === "CollaborationServiceError") {
    if (error.message === "notAuthorized" || error.message === "notFound") {
      return forbidden("PROJECT_MEMORY_NOT_AUTHORIZED");
    }
    if (
      error.message === "versionConflict" ||
      error.message === "idempotencyConflict"
    ) return conflict(`PROJECT_MEMORY_${error.message === "versionConflict" ? "VERSION" : "IDEMPOTENCY"}_CONFLICT`);
    if (error.message === "provenanceUnresolved") {
      return conflict("PROJECT_MEMORY_PROVENANCE_UNRESOLVED");
    }
    if (error.message === "agentInstruction") {
      return forbidden("PROJECT_MEMORY_INSTRUCTION_PROHIBITED");
    }
  }
  return unavailable("PROJECT_MEMORY_WRITE_FAILED");
}

/** Map memory-backed contribution failures to deliberation authority, slot, replay or provenance outcomes. */
function deliberationFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  if (error instanceof Error && error.name === "CollaborationServiceError") {
    if (error.message === "notAuthorized" || error.message === "notFound") {
      return forbidden("AGENT_DELIBERATION_NOT_AUTHORIZED");
    }
    if (
      error.message === "versionConflict" ||
      error.message === "idempotencyConflict"
    ) {
      return conflict(
        `AGENT_DELIBERATION_${error.message === "versionConflict" ? "SLOT" : "IDEMPOTENCY"}_CONFLICT`,
      );
    }
    if (error.message === "provenanceUnresolved") {
      return conflict("AGENT_DELIBERATION_PROVENANCE_UNRESOLVED");
    }
    if (error.message === "agentInstruction") {
      return forbidden("AGENT_DELIBERATION_INSTRUCTION_PROHIBITED");
    }
  }
  return unavailable(stableReasonCode(error, "AGENT_DELIBERATION_FAILED"));
}

/** A catalog failure's stable reason. A deliverable's missing or refused file reads as not found, as on the Output routes. */
function artifactFailure(error: unknown): Error {
  if (isBridgeTransportError(error)) return error;
  if (error instanceof Error && error.name === "ProjectArtifactError") {
    const { code, statusCode } = error as Error & { readonly code: string; readonly statusCode: number };
    return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
  }
  if (error instanceof Error && error.name === "ProjectOutputFileError") {
    return Object.assign(new Error("ARTIFACT_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "ARTIFACT_NOT_FOUND" });
  }
  if (error instanceof Error && error.name === "CollaborationServiceError") return memoryFailure(error);
  return unavailable(stableReasonCode(error, "PROJECT_ARTIFACT_READ_FAILED"));
}

/** Retain only bounded uppercase machine codes from exceptions; replace arbitrary messages with the operation fallback. */
function stableReasonCode(error: unknown, fallback: string): string {
  return error instanceof Error &&
      /^[A-Z][A-Z0-9_]{2,95}$/u.test(error.message)
    ? error.message
    : fallback;
}

/** Recognize an already-mapped status/reason pair so route-specific adapters do not remap it. */
function isBridgeTransportError(error: unknown): error is Error & {
  readonly statusCode: number;
  readonly orchestraReasonCode: string;
} {
  return typeof error === "object" && error !== null &&
    typeof (error as Record<string, unknown>)["statusCode"] === "number" &&
    typeof (error as Record<string, unknown>)["orchestraReasonCode"] ===
      "string";
}

/** Keep the first occurrence of each entry, in order. */
function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/**
 * ADR-336: report bookkeeping with one obvious correct form is tidied, not refused. Orchestra
 * supplies the attempt's own Output reference, so any other the owner cites is dropped, and a
 * review report on a Task without a review contract is ignored.
 */
function tidySubmission(update: AgentTaskUpdate, packet: AgentBridgeTaskPacket, authorizedReviewOutputs: ReadonlySet<string>): AgentTaskUpdate {
  const artifactRefs = update.artifactRefs.filter((ref) =>
    !ref.startsWith("artifact:project-output-revision:") || authorizedReviewOutputs.has(ref));
  const contract = packet.task.executionContract;
  if (update.reviewReport === undefined || contract === undefined || contract.reviewTask !== undefined) {
    return artifactRefs.length === update.artifactRefs.length ? update : { ...update, artifactRefs };
  }
  const { reviewReport: _unrequested, ...rest } = update;
  return { ...rest, artifactRefs };
}

/** ADR-336: report problems the owner can fix, returned with what to change. The Task stays in progress. */
const REPORT_REPAIRS: Readonly<Record<string, { readonly summary: string; readonly guidance: string }>> = {
  PROJECT_GIT_ASSET_MISSING: {
    summary: "The local commit is missing a selected project asset.",
    guidance: "Include the exact installed assets/ files from the Task instructions in the same local commit. Verify the references and resubmit without regenerating or re-uploading files.",
  },
  PROJECT_GIT_ASSET_CHANGED: {
    summary: "A project file differs from the selected asset revision.",
    guidance: "Preserve any edits separately. Use the original bytes from inputs/reviewed/ at the assigned assets/ path, verify the result and resubmit. A different revision needs a new selection.",
  },
  REVIEWED_ASSET_APPROVAL_REQUIRED: {
    summary: "The selected asset is no longer available for private use.",
    guidance: "Keep the work and ask the Manager to check review_assets for the current selection or request approval in Assets. Do not substitute another revision.",
  },
  PROJECT_GIT_SUBMISSION_COMMIT_NOT_IN_BRANCH: {
    summary: "The reported commit is not in this Task's branch. This Task remains in progress.",
    guidance: "Use repositoryChanges with mode=commit and commitSha naming the full exact commit in this Task's retained checkout. A PR must already have its head commit available in that branch. Preserve other work and submit again in this same Task; no file list or repeated valid checks are needed.",
  },
  PROJECT_GIT_COMMIT_INVALID: {
    summary: "The reported commit could not be resolved. This Task remains in progress.",
    guidance: "Verify the full commit SHA in this Task's retained checkout, then submit repositoryChanges with mode=commit and that commitSha. A branch name, abbreviated SHA, tree or unavailable PR commit is not an immutable source result. Do not repeat completed implementation or valid checks.",
  },
  TASK_REPORT_PATH_NOT_FILE: {
    summary: "The report named a directory instead of a file. This Task remains in progress.",
    guidance: "For committed source, submit repositoryChanges with mode=commit and commitSha instead of listing directories. Optional files/checks.files must name individual existing evidence or deliverable files. Correct the report and submit again in this same Task; do not repeat completed work.",
  },
  TASK_REPOSITORY_CHANGES_GIT_REQUIRED: {
    summary: "Repository changes were declared on a Task without a repository. This Task remains in progress.",
    guidance: "This Task has no bound repository, so repositoryChanges can't be delivered. Remove repositoryChanges, list the files you changed in files and submit again, or report blocked if the work needs a repository. No new Task or approval is needed.",
  },
  PROJECT_OUTPUT_REPORTED_FILE_INVALID: {
    summary: "A reported file can't be delivered as Output. This Task remains in progress.",
    guidance: "A file named in files can't be delivered as Output. Name regular files inside this checkout, not links, folders, AGENTS.md, CLAUDE.md, MEMORY.md, or anything in .git, .agents, .claude, .codex, .orchestra, inputs or node_modules. Put deliverables in output/ or name them in files, then submit again in this same Task.",
  },
  PROJECT_OUTPUT_REPORTED_FILE_CHANGED: {
    summary: "A reported file changed after it was reported. This Task remains in progress.",
    guidance: "A file named in files changed after you reported it. Finish editing, then submit again in this same Task so the report matches the files.",
  },
  PROJECT_OUTPUT_REPORTED_FILES_LIMIT: {
    summary: "Too many files were named for Output. This Task remains in progress.",
    guidance: "Name at most 64 files in files. Put a larger set in output/, which is delivered whole, then submit again in this same Task.",
  },
  LOCAL_CODING_WORKSPACE_CAPTURE_LIMIT: {
    summary: "The files to deliver are larger than Output holds. This Task remains in progress.",
    guidance: "The files to deliver are larger than Output can hold. Deliver fewer or smaller files and leave build caches and dependencies out, then submit again in this same Task.",
  },
  PROJECT_OUTPUT_STAGING_EMPTY: {
    summary: "No Output was found to deliver. This Task remains in progress.",
    guidance: "This Task delivers Output, but nothing was found to deliver. Put the deliverable in output/ or name it in files, then submit again in this same Task.",
  },
};

/** ADR-336: plain guidance naming each change the rules refuse and how its owner repairs it. */
function projectGitRepairGuidance(repairs: readonly ProjectGitChangeRepair[]): string {
  const reason: Record<ProjectGitChangeRepair["rule"], string> = {
    private: "is a private file (environment, key, credential or agent settings) that stays out of commits",
    link: "is a symbolic link; commit the file it points to, or leave it out",
    submodule: "is a submodule; leave it out of the commit",
    invalidName: "has a name Windows can't hold; rename it",
    caseCollision: "differs from another path only by letter case; rename one of them",
    credential: "looks like it contains a credential; replace it with a placeholder such as <YOUR_API_KEY>",
    unowned: "is outside your assigned paths. Leave teammate files untouched, report only your own paths and ask the Manager if ownership must change",
    outputFolder: "is in output/, which delivers files separately; keep it out of the commit",
    directory: "is a directory; submit repositoryChanges with mode=commit and commitSha instead, or list individual committed files",
  };
  const head = "The submission needs these corrections:";
  const tail = "Fix these in this same checkout. For source changes commit the correction and submit repositoryChanges.commitSha; " +
    "for a report-only directory mistake correct the report without changing or recommitting source. " +
    "No new Task or approval is needed.";
  // The agent tool shows guidance up to 4,096 characters; leave room for the head, tail and a count.
  let budget = 4_096 - head.length - tail.length - 64;
  const lines: string[] = [];
  for (const repair of repairs.slice(0, 20)) {
    const line = `- ${repair.path}${repair.line === undefined ? "" : ` (line ${repair.line})`} ${reason[repair.rule]}.`;
    if (line.length + 1 > budget) break;
    budget -= line.length + 1;
    lines.push(line);
  }
  const more = repairs.length > lines.length ? [`- …and ${repairs.length - lines.length} more.`] : [];
  return [head, ...lines, ...more, tail].join("\n");
}

/** Failed checks remain on the Task; the activity update is progress, not a terminal report. */
function incompleteObservation(update: AgentTaskUpdate): AgentTaskUpdate {
  const { selfCheckReport, workReport, reviewReport, ...observation } = update;
  return { ...observation, kind: "progress" };
}

/** Select files cited in either report fields or structured references. Only captured revisions grant authority. */
function checkpointFilePaths(value: unknown): readonly string[] {
  const payload = object(value, "TASK_WORKING_SET_PAYLOAD_INVALID");
  const report = taskReportInput({ files: payload["files"], checks: payload["checks"] });
  const paths = new Set(report?.files);
  for (const check of report?.checks ?? []) {
    for (const path of check.files) paths.add(path);
  }

  // Inspect only the reference slots accepted by taskWorkingSetSemanticPayload.
  // A structured citation need not also be claimed as a reported file.
  const fields = {
    workUnits: ["subject", "evidence"],
    observations: ["subjects", "evidence"],
    verifications: ["receipt"],
    unresolvedItems: ["subjects", "evidence"],
    changedResources: ["resource"],
  };
  for (const [section, slots] of Object.entries(fields)) {
    if (payload[section] === undefined) continue;
    for (const entry of boundedArray(payload[section], 128, "TASK_WORKING_SET_PAYLOAD_INVALID")) {
      const item = object(entry, "TASK_WORKING_SET_PAYLOAD_INVALID");
      for (const slot of slots) {
        if (slot === "receipt" && item[slot] === null) continue;
        const references = slot === "subjects" || slot === "evidence"
          ? boundedArray(item[slot], 64, "TASK_WORKING_SET_REFERENCE_INVALID")
          : [item[slot]];
        for (const candidate of references) {
          const reference = compactWorkingSetReference(candidate);
          if (reference.referenceKind === "file") paths.add(reference.referenceId);
        }
      }
    }
  }
  if (paths.size > 64) throw invalid("TASK_REPORT_FILES_LIMIT_EXCEEDED");
  const selected = [...paths];
  if (selected.some(path => path.includes(":"))) throw invalid("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
  return selected;
}

/** Map a typed context-read refusal to its HTTP status and stable reason code. */
/** ADR-354: a refused research step or read keeps its typed reason: state conflicts are 409, malformed steps 400. */
const RESEARCH_STATE_CONFLICTS = new Set([
  "RESEARCH_RUN_PAUSED", "RESEARCH_RUN_STOPPED", "RESEARCH_RUN_NOT_FOUND", "RESEARCH_RUN_BUSY", "RESEARCH_IDEMPOTENCY_CONFLICT",
  "RESEARCH_ATTEMPT_LIMIT_REACHED", "RESEARCH_TIME_LIMIT_REACHED", "RESEARCH_FINISH_REQUESTED", "RESEARCH_OPEN_ATTEMPTS_LIMIT",
  "RESEARCH_JOURNAL_FULL", "RESEARCH_QUESTION_LIMIT", "RESEARCH_ATTEMPT_NOT_OPEN", "RESEARCH_BASELINE_REQUIRED",
  "RESEARCH_EVALUATOR_REQUIRED", "RESEARCH_METHOD_MISMATCH", "RESEARCH_TASK_REQUIRED",
]);
function researchFailure(error: unknown): unknown {
  if (!(error instanceof ResearchRunError)) return error;
  return RESEARCH_STATE_CONFLICTS.has(error.code) ? conflict(error.code) : invalid(error.code);
}

function contextRead<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ConsultantContextReadError) {
      throw Object.assign(new Error(error.code), { statusCode: error.statusCode, orchestraReasonCode: error.code });
    }
    throw error;
  }
}
