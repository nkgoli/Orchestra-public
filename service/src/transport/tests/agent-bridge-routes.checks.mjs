// Verifies authenticated agent-bridge routes, authority, tools, updates, and recovery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, open, readFile, writeFile, lstat, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startRuntimeMcp } from "../../../../integrations/acp/runtime-host/runtime-http-mcp.js";
import { acceptedTerminalReceipt } from "../../../../integrations/acp/runtime-host/terminal-receipt.js";
import { DiagnosticTraceReader } from "../../../dist/infrastructure/diagnostics/diagnostic-trace-reader.js";
import {
  buildHttpServer,
  registerAgentBridgeRoutes,
} from "../../../dist/transport/index.js";
import { ProjectDesignError, canonicalize, engineeringSkillInstructions, taskDesignSkillInstructions } from "../../../dist/domain/index.js";
import { AgentBridgeService, ManagerContextBridgeService, ProjectArtifactError, ProjectReadContextBridgeService } from "../../../dist/application/index.js";
import { LocalProjectGitWorkspace, ProjectCorpusWorkspaceSource, captureSelectedWorkspaceEvidence } from "../../../dist/infrastructure/runtime/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "../../../dist/infrastructure/runtime/hardened-git.js";
import { ProjectOutputFileError } from "../../../dist/infrastructure/runtime/project-output-file-reader.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  await verifyReadInPlaceSourceContract();
  await verifyAsyncUpdateFailureContract();
  await assertContractCase("P10DUALAGENTBR-01/NFR-SEC-001: human Manager grant cannot bypass its catalog with native memory or design writes", async () => {
    let effects = 0;
    const memory = { tenantId: "tenant:1", projectId: "project:1", actorId: "lead", actorKind: "agent", classification: ["internal"] };
    const context = { authority: async () => ({ sessionKind: "human", memory, corpus: { projectId: "project:1" } }) };
    const unexpected = () => assert.fail("human session has no Task grant");
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: { tenantId: "tenant:1", subjectId: "manager-context:human", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "human-write" }, correlationIds: { nextId: () => "human-write" },
      registerRoutes(instance) {
        const dependencies = [instance, { task: () => null, executionTask: unexpected, update: unexpected, workingSetSession: unexpected }];
        dependencies[3] = {};
        dependencies[8] = { writeAgentMemory: async () => { effects++; }, readMemory: async () => undefined };
        dependencies[10] = context;
        dependencies[20] = { list: async () => [], read: async () => undefined,
          save: async () => { effects++; }, saveScreen: async () => { effects++; }, editScreen: async () => { effects++; } };
        registerAgentBridgeRoutes(...dependencies);
      },
    });
    try {
      for (const [url, payload] of [
        ["/agent/v1/memory", { key: "shared", content: "change", idempotencyKey: "memory-write" }],
        ["/agent/v1/designs/write", { name: "app", expectedRevision: 0, design: {}, idempotencyKey: "design-write" }],
        ["/agent/v1/designs/screen", { name: "app", baseRevision: 1, screen: {}, idempotencyKey: "screen-write" }],
        ["/agent/v1/designs/edit", { name: "app", screen: "home", edits: [{ old_str: "a", new_str: "b" }], idempotencyKey: "screen-edit" }],
      ]) {
        const response = await server.inject({ method: "POST", url, payload });
        assert.equal(response.statusCode, 403, response.body);
        assert.equal(response.json().code, "MANAGER_TOOL_PROJECT_SESSION_REQUIRED");
      }
      assert.equal(effects, 0);
    } finally { await server.close(); }
  });
  await assertContractCase("P10IMAGEGEN-01/NFR-SEC-001: only the exact Task attempt can generate an image with a stable request key", async () => {
    const calls = [];
    const server = await buildHttpServer({
      authenticator: { authenticate: async request => {
        const token = request.authorizationHeader?.replace(/^Bearer /u, "");
        return token === "agent" || token === "reader"
          ? { status: "authenticated", subject: { tenantId: "tenant:1", subjectId: "attempt:1",
            method: token === "agent" ? "agentAttempt" : "agentRead" } } : { status: "denied" };
      } }, requestIds: { nextId: () => "request:image" }, correlationIds: { nextId: () => "correlation:image" },
      registerRoutes(instance) { registerAgentBridgeRoutes(instance,
        { task: () => null, executionTask: () => null, update: async () => null, workingSetSession: () => null },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined,
        { generate: async input => { calls.push(input); return { path: "generated-images/image-00000000-0000-4000-8000-000000000001.png",
          digest: "a".repeat(64), bytes: 100, mediaType: "image/png" }; } }); },
    });
    const post = (token, body, key) => server.inject({ method: "POST", url: "/agent/v1/images/generate",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": key }, payload: body });
    try {
      const body = { prompt: "a game sprite", requestKey: "image-1" };
      assert.equal((await post("reader", body, "image-1")).statusCode, 404);
      assert.equal((await post("agent", body, "different")).statusCode, 400);
      assert.equal((await post("agent", { ...body, model: "maker/substitute" }, "image-1")).statusCode, 400);
      const response = await post("agent", body, "image-1");
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(JSON.parse(response.body).mediaType, "image/png");
      assert.deepEqual(calls, [{ subjectId: "attempt:1", prompt: "a game sprite", requestKey: "image-1" }]);
    } finally { await server.close(); }
  });
  await assertContractCase("ADR-234/NFR-SEC-001: consultation token reads evidence but cannot mutate through HTTP", async () => {
    let current = true, afterRead = () => {}, observed;
    const context = new ProjectReadContextBridgeService({ tenantId: "tenant:1", nextId: () => "one", digest: () => "b".repeat(64),
      isCurrent: async () => current,
      capabilities: { issue: () => ({ bearerToken: "read-token", tokenDigest: "read-token" }), matches: (a, b) => a === b } });
    const reader = context.provision({ projectId: "project:one", projectRevision: 1, agentId: "agent:one", runtimeKind: "codex-cli",
      consultationId: "consultation:one", contextReceiptId: "receipt:one", round: 1, contextHash: "a".repeat(64) });
    const result = { body: "current project evidence" };
    const read = async (_input, authority) => { observed = authority; afterRead(); return result; };
    // ADR-316: the artifact catalog as the bridge calls it; a reader's scope holds no Inputs.
    const artifactCalls = [];
    const artifacts = {
      list: async (scope, filter) => { observed = scope; artifactCalls.push(["list", scope, filter]); afterRead();
        return { artifacts: [{ id: "report:1", type: "research", title: "Market", cite: "Artifacts/report:1" }], counts: { research: 1 } }; },
      read: async (scope, id, options) => { observed = scope; artifactCalls.push(["read", scope, id, options]); afterRead();
        if (id === "report:missing") throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
        return { artifact: { id, type: "research", title: "Market" }, content: "# Market" }; },
    };
    const server = await buildHttpServer({
      authenticator: { authenticate: async request => {
        const principal = context.authenticate(request.authorizationHeader?.replace(/^Bearer /u, "") ?? "");
        return principal ? { status: "authenticated", subject: { ...principal, method: "agentRead" } } : { status: "denied" };
      } }, requestIds: { nextId: () => "request:read" }, correlationIds: { nextId: () => "correlation:read" },
      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        instance.post("/agent/v1/new-write", () => assert.fail("future write endpoint must not inherit read authority"));
        registerAgentBridgeRoutes(instance, {
          task: () => assert.fail("no synthetic Task"), executionTask: () => assert.fail("no execution authority"),
          update: () => assert.fail("no writes"), workingSetSession: () => assert.fail("no Task workspace"),
        }, undefined, {}, undefined, undefined, undefined,
        { search: read, fetch: read, verifyRepositoryReference: read }, { readReport: read },
        { now: () => "2026-09-18T12:00:00.000Z" }, undefined, undefined,
        { query: async query => {
          observed = query; afterRead();
          const anchor = { observedAt: "2026-09-18T12:00:00.000Z", diagnosticId: "diagnostic:one", component: "sidecar",
            sequence: 1, fields: { code: "ACP_TURN_STARTED", severity: "info", requestId: "request:one" } };
          const failure = { observedAt: "2026-09-18T12:00:01.000Z", diagnosticId: "diagnostic:two", component: "sidecar",
            sequence: 2, fields: { code: "MCP_REQUEST_FAILED", severity: "error", outcome: "failed", requestId: "request:one",
              reasonCode: "MCP_ENDPOINT_NOT_FOUND", instanceId: "bundled:playwright", subsystem: "toolGateway",
              counters: { configurationVersion: 3 } } };
          return { status: "ok", records: query.diagnosticId === "diagnostic:one" && !query.includeRelated ? [anchor] :
            query.includeRelated ? [anchor, failure] : [], truncatedScan: false, scanned: 2 };
        } }, context, undefined, undefined, undefined, artifacts);
      },
    });
    const call = (url, payload = {}, method = "POST") => server.inject({ method, url, payload: method === "POST" ? payload : undefined,
      headers: { authorization: "Bearer read-token" } });
    try {
      const guide = await call("/agent/v1/designs/skill", { skill: "frontend-design" });
      assert.equal(guide.statusCode, 200, guide.body);
      assert.equal(guide.json().instructions, taskDesignSkillInstructions("frontend-design"));
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/skill", payload: {} })).statusCode, 401);
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/engineering/skill", payload: {} })).statusCode, 401);
      assert.equal((await call("/agent/v1/engineering/skill", {}, "GET")).statusCode, 404);
      for (const [url, payload] of [
        ["/agent/v1/corpus/search", { idempotencyKey: "search:1", text: "failure", resultLimit: 5, maxTokens: 500, sourceKinds: ["projectMemory"] }],
        ["/agent/v1/corpus/fetch", { idempotencyKey: "fetch:1", searchOperationId: "search:1", resultId: "result:1" }],
        ["/agent/v1/corpus/repository-reference", { idempotencyKey: "verify:1", revision: "a".repeat(40), blobHash: "b".repeat(40), relativePath: "README.md", startLine: 1, endLine: 2 }],
        ["/agent/v1/reports/read", { recordId: "report:1" }],
        ["/agent/v1/diagnostics/read_trace", { workItemId: "task:one" }],
        ["/agent/v1/diagnostics/investigate_failure", { diagnosticId: "diagnostic:one" }],
        ["/agent/v1/artifacts/list", { type: "research" }],
        ["/agent/v1/artifacts/read", { id: "report:1" }],
      ]) {
        current = true;
        afterRead = () => {};
        const response = await call(url, payload);
        assert.equal(response.statusCode, 200, response.body);
        assert.equal(observed.projectId, "project:one");
        if (url.includes("corpus")) assert.equal(observed.repositoryScope, "project");
        afterRead = () => { current = false; };
        assert.equal((await call(url, payload)).statusCode, 409, "revocation during I/O withholds late evidence");
        current = true;
        afterRead = () => {};
      }
      for (const url of ["/agent/v1/memory", "/agent/v1/updates", "/agent/v1/jira/tasks", "/agent/v1/new-write",
        "/agent/v1/desktop/execute", "/agent/v1/manager/commands", "/agent/v1/delivery-preview/static", "/projects"]) {
        assert.equal((await call(url)).statusCode, 404, url);
      }
      assert.equal((await call("/agent/v1/corpus/search", {}, "GET")).statusCode, 404);
      assert.equal((await call("/agent/v1/diagnostics/read_trace", { projectId: "project:two" })).statusCode, 400);
      // A reader lists and reads the catalog without the human's Inputs, and cannot name another project.
      assert.ok(artifactCalls.length >= 4);
      assert.ok(artifactCalls.every(([, scope]) => scope.projectId === "project:one" && Array.isArray(scope.inputs) && scope.inputs.length === 0));
      assert.equal((await call("/agent/v1/artifacts/list", { projectId: "project:two" })).statusCode, 400);
      // Exercise the owned HTTP MCP -> scoped trace route, including late revocation.
      const base = await server.listen({ host: "127.0.0.1", port: 0 });
      const client = new Client({ name: "consultation-evidence", version: "1" }, { capabilities: {} });
      let runtimeMcp; const prior = new Map();
      try {
        const env = { ORCHESTRA_AGENT_BRIDGE_URL: base, ORCHESTRA_AGENT_BRIDGE_TOKEN: reader.bearerToken,
          ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" };
        for (const [key, value] of Object.entries(env)) { prior.set(key, process.env[key]); process.env[key] = value; }
        runtimeMcp = await startRuntimeMcp({ runtimeRoot: fileURLToPath(new URL("../../../../integrations/acp/managed-runtime", import.meta.url)), environment: env, fetchImpl: async () => new Response(JSON.stringify({ version: 0, connections: [] })) });
        const endpoint = runtimeMcp.servers.find(server => server.name === "orchestra");
        await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), { requestInit: { headers: Object.fromEntries(endpoint.headers.map(header => [header.name, header.value])) } }));
        // The reader's actual MCP session reaches the authenticated service, without a Task or a workspace.
        const engineering = await client.callTool({ name: "engineering_guide", arguments: { skill: "documentation" } });
        assert.deepEqual(JSON.parse(engineering.content[0].text), { id: "documentation", instructions: engineeringSkillInstructions("documentation") });
        const evidence = await client.callTool({ name: "read_trace", arguments: { workItemId: "task:one" } });
        assert.equal(evidence.isError, undefined);
        assert.equal(JSON.parse(evidence.content[0].text).projectId, "project:one");
        assert.equal(observed.workItemId, "task:one");
        const investigation = await client.callTool({ name: "investigate_failure", arguments: { diagnosticId: "diagnostic:one" } });
        const investigationBody = JSON.parse(investigation.content[0].text);
        assert.equal(investigationBody.status, "ok");
        assert.equal(investigationBody.firstObservedFailure.reasonCode, "MCP_ENDPOINT_NOT_FOUND");
        assert.equal(investigationBody.timeline[1].instanceId, "bundled:playwright");
        assert.deepEqual(investigationBody.timeline[1].counters, { configurationVersion: 3 });
        assert.equal((await client.callTool({ name: "notify_completion", arguments: {} })).isError, true);
        // ADR-316: the reader's artifact tools reach the catalog through its bridge, and a catalog failure keeps its reason.
        const listing = await client.callTool({ name: "artifact_list", arguments: { type: "research", text: "market" } });
        assert.equal(listing.isError, undefined);
        assert.deepEqual(JSON.parse(listing.content[0].text).artifacts.map(({ cite }) => cite), ["Artifacts/report:1"]);
        assert.deepEqual(artifactCalls.at(-1)[2], { type: "research", text: "market" });
        const opened = await client.callTool({ name: "artifact_read", arguments: { id: "report:1" } });
        assert.equal(JSON.parse(opened.content[0].text).content, "# Market");
        const missing = await client.callTool({ name: "artifact_read", arguments: { id: "report:missing" } });
        // Not found reads alike for every resource, as the transport's envelope keeps it.
        assert.deepEqual([missing.isError, missing.content[0].text], [true, "RESOURCE_NOT_FOUND"]);
        // A Manager can use the overview's citation directly without losing the scoped catalog check.
        const citation = JSON.parse(listing.content[0].text).artifacts[0].cite;
        const cited = await client.callTool({ name: "artifact_read", arguments: { id: citation } });
        assert.deepEqual(cited.content, opened.content);
        const task = "task:84bf7e78-ac47-4235-8998-5e1dccd02006";
        for (const id of [`deliverable:${task}`, `Artifacts/deliverable:${task}`]) {
          const model = await client.callTool({ name: "artifact_read", arguments: { id, path: "scene.json" } });
          assert.equal(model.isError, undefined);
          assert.deepEqual(artifactCalls.at(-1).slice(2), [`deliverable:${task}`, { path: "scene.json" }]);
          assert.equal(artifactCalls.at(-1)[1].projectId, "project:one");
        }
        const beforeInvalid = artifactCalls.length;
        for (const id of [task, "submission:123", "Artifacts/Artifacts/report:1", "Artifacts/../report:1",
          "Artifacts/deliverable:task:123/model.glb", "Artifacts/report:1?x=1", "asset:1"]) {
          assert.equal((await client.callTool({ name: "artifact_read", arguments: { id } })).isError, true, id);
        }
        assert.equal(artifactCalls.length, beforeInvalid, "invalid aliases never reach the catalog");
        context.revoke(reader.subjectId);
        const revoked = await client.callTool({ name: "read_trace", arguments: { workItemId: "task:one" } });
        assert.equal(revoked.isError, undefined);
        assert.equal(JSON.parse(revoked.content[0].text).status, "rejected");
      } finally { await client.close(); await runtimeMcp?.close(); for (const [key, value] of prior) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
      context.revoke(reader.subjectId);
      assert.equal((await call("/agent/v1/diagnostics/read_trace")).statusCode, 401);
    } finally { await server.close(); }
  });
  await assertContractCase("ADR-232/PM-125: report-only completion omits empty delivery cards and preserves edits and explicit operations", async () => {
    const submissions = [], notifications = [], receipts = new Map();
    let deliveryFailure, outputFailure, validationFailure, workKind;
    const designCalls = [];
    let afterDeliveryFailure = () => {};
    let captures = 0, seals = 0, changedPaths = [], git = { operation: "work" };
    const contract = { action: "work", artifactPolicy: "projectOutput" };
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: {
      workItemId: "task:1", scope: { projectId: "project:1" }, executionContract: contract } };
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: "attempt:1", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet,
          workingSetSession: () => ({ packet, workspaceRoot: "C:/bound", continuity: { fence: 1 } }),
          update: async (_subject, update) => {
            const previous = receipts.get(update.idempotencyKey);
            if (previous) assert.deepEqual(update, previous, "a reused key cannot change the notification");
            receipts.set(update.idempotencyKey, structuredClone(update));
            notifications.push(update);
            return { kind: update.kind };
          },
        }, undefined, {
          validate: async () => {
            if (validationFailure) throw validationFailure;
            return { id: "task:1", kind: workKind, tenantId: "tenant:local", projectId: "project:1", executionContract: { ...contract, git } };
          },
          submit: async (_packet, update) => { submissions.push(structuredClone(update)); },
        }, { prepareSubmission: async () => { captures++; if (outputFailure) throw new Error(outputFailure); return { revision: "r".repeat(64) }; } }, undefined, {
          snapshot: async () => ({ digest: `sha256:${"a".repeat(64)}`, files: [] }),
        }, undefined, undefined, undefined, undefined, {
          prepareSubmission: async ({ validate, repositoryChanges, packet: actualPacket, workspace, fence }) => {
            await validate();
            assert.equal(actualPacket, packet); assert.equal(workspace, "C:/bound"); assert.equal(fence, 1);
            if (repositoryChanges?.mode === "commit" && deliveryFailure) {
              afterDeliveryFailure();
              throw typeof deliveryFailure === "string" ? new Error(deliveryFailure) : deliveryFailure;
            }
            seals++; return { candidateId: "candidate:1", changedPaths };
          },
        }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          bindAttemptChecks: async (tenant, project, owner, report) => {
            designCalls.push([tenant, project, owner, report.attemptId]);
            return { report, gap: "Missing native check evidence." };
          },
        });
      },
    });
    let serial = 0;
    const send = (override = {}) => server.inject({ method: "POST", url: "/agent/v1/updates", payload: {
      kind: "submission", summary: "Investigation findings.", idempotencyKey: `report:${++serial}`,
      artifactRefs: [], checkRefs: [], reportOnly: true, ...override,
    } });
    const complete = async (override = {}) => {
      const response = await send(override);
      assert.equal(response.statusCode, 202, response.body);
      assert.notEqual(response.json().outcome, "needsWork", response.body);
      return submissions.at(-1);
    };
    try {
      const report = await complete();
      assert.equal(report.workReport.reportOnly, true);
      assert.deepEqual(report.artifactRefs, []);
      assert.equal(captures, 0, "no automatic Output publication even under projectOutput policy");
      assert.equal(seals, 1, "existing Git truth remains recorded");
      delete contract.action;
      assert.deepEqual((await complete()).artifactRefs, [], "legacy ordinary work can report without files");
      contract.action = "work";

      changedPaths = ["docs/guidelines/DIAGNOSTICS.md"];
      assert.deepEqual((await complete()).artifactRefs, ["artifact:git-candidate:candidate:1"], "real documentation changes remain reviewable");
      changedPaths = undefined;
      assert.deepEqual((await complete()).artifactRefs, ["artifact:git-candidate:candidate:1"], "unknown change state cannot be hidden");
      changedPaths = [];
      git = { operation: "work", targetRef: "refs/heads/main", expectedTargetCommit: "a".repeat(40) };
      assert.deepEqual((await complete()).artifactRefs, ["artifact:git-candidate:candidate:1"], "explicit native delivery stays visible");
      git = { operation: "integration" };
      assert.deepEqual((await complete()).artifactRefs, ["artifact:git-candidate:candidate:1"]);
      git = { operation: "work" };
      assert.equal(captures, 0);

      for (const action of ["publishPreview", "verifyPreview"]) {
        contract.action = action;
        assert.deepEqual((await complete()).artifactRefs, [`artifact:project-output-revision:${"r".repeat(64)}`], "explicit publication still captures Output");
      }
      contract.action = "work";
      assert.equal(captures, 2);
      changedPaths = ["src/app.ts"];
      for (const reportOnly of [false, undefined]) {
        const delivered = await complete({ reportOnly });
        assert.deepEqual(delivered.artifactRefs, ["artifact:git-candidate:candidate:1", `artifact:project-output-revision:${"r".repeat(64)}`]);
      }
      assert.equal(captures, 4, "legacy and explicit file delivery retain their behavior");
      changedPaths = [];
      assert.deepEqual((await complete({ reportOnly: undefined })).artifactRefs,
        [`artifact:project-output-revision:${"r".repeat(64)}`], "Output-only delivery never implies Git changes");
      const sealCount = seals;
      const incomplete = await send({ checks: [{ name: "required acceptance", outcome: "failed", details: "Not finished.", required: true }] });
      assert.equal(incomplete.statusCode, 202, incomplete.body);
      assert.equal(incomplete.json().outcome, "needsWork");
      assert.equal(incomplete.json().reasonCode, "TASK_CHECKS_INCOMPLETE");
      assert.match(incomplete.json().guidance, /same Task.*resubmit/u);
      assert.match(incomplete.json().guidance, /Required checks to repair/u);
      assert.equal(seals, sealCount, "report-only cannot bypass required checks");
      assert.equal(captures, 5);
      for (const override of [{ reportOnly: "yes" }, { kind: "question" }]) {
        const rejected = await send(override);
        assert.equal(rejected.statusCode, 400, rejected.body);
      }
      const repositoryChanges = { mode: "commit", paths: ["docs/guide.md"] };
      const retry = { repositoryChanges, idempotencyKey: "same-completion", reportOnly: true };
      const submittedBefore = submissions.length, capturedBefore = captures, sealedBefore = seals;
      deliveryFailure = "PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED";
      for (let repeat = 0; repeat < 2; repeat++) {
        const pending = await send(retry);
        assert.equal(pending.statusCode, 202, pending.body);
        assert.equal(pending.json().outcome, "needsWork");
        assert.match(pending.json().guidance, /Edits awaiting commit.*same Task, checkout and conversation/u);
      }
      assert.equal(submissions.length, submittedBefore, "repair never closes or submits the Task");
      assert.equal(captures, capturedBefore); assert.equal(seals, sealedBefore);
      const feedback = notifications.at(-1);
      assert.equal(feedback.kind, "progress");
      assert.notEqual(feedback.idempotencyKey, retry.idempotencyKey);
      deliveryFailure = undefined; changedPaths = ["docs/guide.md"];
      const repaired = await complete(retry);
      assert.deepEqual(repaired.workReport.repositoryChanges, repositoryChanges);
      assert.deepEqual(repaired.artifactRefs, ["artifact:git-candidate:candidate:1"]);
      assert.equal(notifications.at(-1).idempotencyKey, retry.idempotencyKey, "original completion key remains usable");
      deliveryFailure = "PROJECT_GIT_REPORTED_CHANGE_MISSING";
      assert.equal((await send({ ...retry, idempotencyKey: "missing" })).json().reasonCode, deliveryFailure);
      // ADR-370/FR-GIT-001/PM-125: shared labels can retain separate checkouts; repair exact admitted sources in place.
      const exactSources = [{ candidateId: "candidate:dependency", commitSha: "b".repeat(40), workItemVersion: 5 }];
      git = { operation: "work", sharedCheckout: "request:shared", sourceCandidates: exactSources, ownedPaths: ["docs/guide.md"] };
      const savedGit = structuredClone(git), sourceRetry = { ...retry, idempotencyKey: "missing-dependency-source" };
      const countsBeforeSourceRepair = [submissions.length, captures, seals];
      deliveryFailure = "PROJECT_GIT_SOURCE_NOT_INTEGRATED";
      for (let repeat = 0; repeat < 2; repeat++) {
        const pending = await send(sourceRetry);
        assert.equal(pending.statusCode, 202, pending.body);
        assert.deepEqual([pending.json().outcome, pending.json().reasonCode], ["needsWork", deliveryFailure]);
        assert.match(pending.json().guidance, /every exact executionContract\.git\.sourceCandidates commit/u);
        assert.match(pending.json().guidance, /same Task, retained checkout and conversation.*merge only missing declared sources/u);
        assert.match(pending.json().guidance, /VERIFYING alone does not require another human approval.*honor explicit human constraints and separate review decisions/u);
        assert.match(pending.json().guidance, /ownedPaths and actual conflicts/u);
        assert.match(pending.json().guidance, /Do not reset, switch branches, rewrite the contract, change the project target or publish/u);
        assert.equal(notifications.at(-1).kind, "progress", "a source repair is not a terminal receipt");
        assert.match(notifications.at(-1).idempotencyKey, /^git-repair:/u);
      }
      assert.deepEqual([submissions.length, captures, seals], countsBeforeSourceRepair, "source refusal does not submit or seal incomplete history");
      assert.deepEqual(git, savedGit, "repair guidance leaves exact source/version/path grants unchanged");
      deliveryFailure = undefined;
      const sourceRepaired = await complete(sourceRetry);
      assert.deepEqual(sourceRepaired.workReport.repositoryChanges, repositoryChanges);
      assert.equal(submissions.length, countsBeforeSourceRepair[0] + 1);
      assert.equal(notifications.at(-1).idempotencyKey, sourceRetry.idempotencyKey, "the original completion key stays usable after source repair");
      deliveryFailure = "PROJECT_GIT_SOURCE_NOT_INTEGRATED";
      for (const strictGit of [
        { operation: "work" },
        { operation: "work", sourceCandidates: [] },
        { operation: "work", sourceCandidates: exactSources, targetRef: "refs/heads/main", expectedTargetCommit: "a".repeat(40) },
        { operation: "integration", sourceCandidates: exactSources },
      ]) {
        git = strictGit;
        const rejected = await send({ ...retry, idempotencyKey: `strict-source-${++serial}` });
        assert.equal(rejected.statusCode, 409, rejected.body);
        assert.equal(rejected.json().code, deliveryFailure);
      }
      assert.equal(submissions.length, countsBeforeSourceRepair[0] + 1, "ungranted/target-specific errors stay refusals");
      git = savedGit;
      afterDeliveryFailure = () => { validationFailure = Object.assign(new Error("TASK_EXECUTION_AUTHORITY_CHANGED"), {
        statusCode: 409, orchestraReasonCode: "TASK_EXECUTION_AUTHORITY_CHANGED" }); };
      const notificationsBeforeRevocation = notifications.length;
      const revoked = await send({ ...retry, idempotencyKey: "source-repair-revoked" });
      assert.equal(revoked.statusCode, 409, revoked.body);
      assert.equal(revoked.json().code, "TASK_EXECUTION_AUTHORITY_CHANGED");
      assert.equal(notifications.length, notificationsBeforeRevocation, "revoked authority cannot receive a repair progress receipt");
      validationFailure = undefined;
      afterDeliveryFailure = () => {};
      git = { operation: "work" };
      // P10REPAIR-01/ADR-336: changes the rules refuse return to the same owner, every file named.
      deliveryFailure = Object.assign(new Error("PROJECT_GIT_CHANGES_NEED_REPAIR"), { reasonCode: "PROJECT_GIT_CHANGES_NEED_REPAIR",
        repairs: [{ path: ".env", rule: "private" }, { path: "docs/setup.md", rule: "credential", line: 2 }, { path: "unknown", rule: "other" }] });
      const submittedBeforeRepair = submissions.length;
      const refused = await send({ ...retry, idempotencyKey: "refused" });
      assert.equal(refused.statusCode, 202, refused.body);
      assert.equal(refused.json().outcome, "needsWork");
      assert.equal(refused.json().reasonCode, "PROJECT_GIT_CHANGES_NEED_REPAIR");
      assert.match(refused.json().guidance, /- \.env .*private/u);
      assert.match(refused.json().guidance, /- docs\/setup\.md \(line 2\) .*placeholder/u);
      assert.doesNotMatch(refused.json().guidance, /unknown/u, "only known rules are named");
      assert.equal(submissions.length, submittedBeforeRepair, "a refused change never submits the Task");
      assert.equal(notifications.at(-1).kind, "progress");
      assert.match(notifications.at(-1).idempotencyKey, /^git-repair:/u);
      deliveryFailure.repairs = Array.from({ length: 50 }, (_, index) => ({ path: `${"deep/".repeat(150)}file-${index}.env`, rule: "private" }));
      const long = (await send({ ...retry, idempotencyKey: "refused-long" })).json().guidance;
      assert.ok(long.length <= 4_096, "the agent tool shows the whole list");
      assert.match(long, /…and \d+ more\.\nFix these/u);
      const kept = await complete({ repositoryChanges: { ...repositoryChanges, mode: "keepUncommitted" } });
      assert.equal(kept.workReport.repositoryChanges.mode, "keepUncommitted");
      assert.equal((await send({ kind: "question", repositoryChanges })).statusCode, 400);
      assert.equal((await send({ repositoryChanges: { mode: "commit", paths: ["../other"] } })).statusCode, 400);

      // P10REPAIR-01/ADR-336: report bookkeeping with one obvious correct form is tidied, not refused.
      deliveryFailure = undefined; changedPaths = [];
      const staleOutput = `artifact:project-output-revision:${"s".repeat(64)}`;
      const tidied = await complete({ artifactRefs: ["artifact:a", "artifact:a", staleOutput], checkRefs: ["check:a", "check:a"],
        evidenceRefs: ["evidence:a", "evidence:a"], risks: ["Risk.", "Risk."], reviewReport: { kind: "consolidatedReview", findings: [] } });
      assert.deepEqual([tidied.artifactRefs, tidied.checkRefs, tidied.evidenceRefs, tidied.risks],
        [["artifact:a"], ["check:a"], ["evidence:a"], ["Risk."]]);
      assert.equal(tidied.reviewReport, undefined, "a review report the Task did not ask for is ignored");
      assert.deepEqual((await complete({ reportOnly: undefined, artifactRefs: [staleOutput] })).artifactRefs,
        [`artifact:project-output-revision:${"r".repeat(64)}`], "the attempt's own Output replaces another reference");
      // Report problems the owner can fix come back to it; the Task is not submitted.
      const submittedBeforeReportRepair = submissions.length;
      git = undefined;
      const undeliverable = await send({ repositoryChanges, idempotencyKey: "no-repository" });
      assert.equal(undeliverable.statusCode, 202, undeliverable.body);
      assert.deepEqual([undeliverable.json().outcome, undeliverable.json().reasonCode], ["needsWork", "TASK_REPOSITORY_CHANGES_GIT_REQUIRED"]);
      assert.match(undeliverable.json().guidance, /no bound repository.*Remove repositoryChanges/u);
      git = { operation: "work" };
      for (const code of ["PROJECT_OUTPUT_REPORTED_FILE_INVALID", "PROJECT_OUTPUT_REPORTED_FILE_CHANGED",
        "PROJECT_OUTPUT_REPORTED_FILES_LIMIT", "LOCAL_CODING_WORKSPACE_CAPTURE_LIMIT", "PROJECT_OUTPUT_STAGING_EMPTY"]) {
        outputFailure = code;
        const pending = await send({ reportOnly: undefined, idempotencyKey: `output-${code}` });
        assert.equal(pending.statusCode, 202, pending.body);
        assert.deepEqual([pending.json().outcome, pending.json().reasonCode], ["needsWork", code]);
        assert.match(pending.json().guidance, /submit again in this same Task/u);
        assert.equal(notifications.at(-1).kind, "progress");
        assert.match(notifications.at(-1).idempotencyKey, /^report-repair:/u);
      }
      assert.equal(submissions.length, submittedBeforeReportRepair, "a repairable report never submits the Task");
      outputFailure = "PROJECT_OUTPUT_ATTEMPT_MISSING";
      assert.equal((await send({ reportOnly: undefined })).statusCode, 409, "a real failure still fails");
      outputFailure = undefined;
      // FR-GIT-004/PM-125: the native completion tool can identify code with one immutable commit.
      changedPaths = ["src/implemented.ts"];
      const commitOnly = { mode: "commit", commitSha: "c".repeat(40) };
      const committed = await complete({ repositoryChanges: commitOnly });
      assert.deepEqual(committed.workReport.repositoryChanges, commitOnly);
      assert.deepEqual(committed.workReport.files, [], "source files need not be duplicated as report evidence");
      assert.deepEqual(committed.artifactRefs, ["artifact:git-candidate:candidate:1"]);
      for (const code of ["PROJECT_GIT_COMMIT_INVALID", "PROJECT_GIT_SUBMISSION_COMMIT_NOT_IN_BRANCH", "TASK_REPORT_PATH_NOT_FILE"]) {
        deliveryFailure = code;
        const beforeRepair = submissions.length;
        const repaired = await send({ repositoryChanges: commitOnly });
        assert.equal(repaired.statusCode, 202, repaired.body);
        assert.deepEqual([repaired.json().outcome, repaired.json().reasonCode], ["needsWork", code]);
        assert.match(repaired.json().guidance, /commitSha/u);
        assert.equal(submissions.length, beforeRepair, "an invalid source report is not a completed Task");
      }
      deliveryFailure = Object.assign(new Error("PROJECT_GIT_CHANGES_NEED_REPAIR"), {
        reasonCode: "PROJECT_GIT_CHANGES_NEED_REPAIR", repairs: [{ path: "output/evidence", rule: "directory" }],
      });
      const directoryRepair = await send({ repositoryChanges: { mode: "commit", paths: ["output/evidence"] } });
      assert.equal(directoryRepair.json().outcome, "needsWork");
      assert.match(directoryRepair.json().guidance, /output\/evidence is a directory/u);
      assert.match(directoryRepair.json().guidance, /without changing or recommitting source/u);
      deliveryFailure = undefined;
      assert.deepEqual(designCalls, []);
      workKind = "design";
      contract.artifactPolicy = "projectOutput";
      contract.action = "work";
      changedPaths = [];
      const beforeDesign = submissions.length;
      const native = await send({ reportOnly: true });
      assert.equal(native.json().outcome, "needsWork", native.body);
      assert.deepEqual(designCalls, [["tenant:local", "project:1", packet.agentId, packet.attemptId]]);
      assert.equal(submissions.length, beforeDesign);
    } finally { await server.close(); }
  });
  await assertContractCase("NFR-SUP-001/PM-125: Manager and consultant trace reads are scoped, bounded and revoked after I/O", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-agent-trace-"));
    const now = "2026-09-17T12:20:00.000Z";
    let current = true, afterRead = () => {};
    const context = new ManagerContextBridgeService({ tenantId: "tenant:local", nextId: () => "lead:trace",
      digest: value => createHash("sha256").update(value).digest("hex"), isCurrent: async () => current,
      capabilities: { issue: () => ({ bearerToken: "lead-token", tokenDigest: "digest" }),
        matches: (value, digest) => value === "lead-token" && digest === "digest" } });
    const manager = context.provision({ projectId: "project:one", projectRevision: 1, agentId: "lead:one",
      workspaceRoot: "unused", runtimeKind: "codex-cli" });
    const packet = { agentId: "agent:one", attemptId: "attempt:one", task: { workItemId: "task:one", workItemVersion: 1,
      scope: { tenantId: "tenant:local", projectId: "project:one" } } };
    const records = Array.from({ length: 70 }, (_, i) => ({
      schemaVersion: "orchestra.diagnostic.v1", component: "sidecar", severity: i === 0 ? "error" : "info",
      code: i === 0 ? "TURN_FAILED" : "TURN_PROGRESS", projectId: "project:one", workItemId: "task:one", attemptId: "attempt:one",
      diagnosticId: `diagnostic:${i}`, observedAt: `2026-09-17T12:10:${String(i % 60).padStart(2, "0")}.000Z`,
      traceId: "trace:one", correlationId: "correlation:one", assignmentGeneration: "2",
      runtimeSessionId: "s".repeat(120), runtimeTurnId: "t".repeat(120), requestId: "r".repeat(120),
      stage: "stage".repeat(12), reasonCode: "EXAMPLE_FAILURE", durationMs: 10,
    }));
    records.push({ ...records[0], projectId: "project:two", diagnosticId: "foreign", traceId: "trace:two", correlationId: "correlation:two" });
    await writeFile(join(root, "sidecar.jsonl"), records.map(r => JSON.stringify(r)).join("\n"));
    const reader = new DiagnosticTraceReader({ logDirectory: root });
    const server = await buildHttpServer({
      authenticator: { /** Authenticates the bearer token into its bounded bridge subject. */ async authenticate(request) {
        const subject = context.authenticate(request.authorizationHeader?.replace(/^Bearer /u, "") ?? "");
        if (subject) return { status: "authenticated", subject: { ...subject, method: "agentAttempt" } };
        if (request.authorizationHeader === "Bearer task-token") return { status: "authenticated",
          subject: { tenantId: "tenant:local", subjectId: "attempt:one", method: "agentAttempt" } };
        if (request.localSessionHeader) return { status: "authenticated",
          subject: { tenantId: "tenant:local", subjectId: "human", method: "localSession" } };
        return { status: "denied" };
      } }, requestIds: { nextId: () => "request:trace" }, correlationIds: { nextId: () => "correlation:trace" },
      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        instance.get("/diagnostics/trace", () => assert.fail("agent credentials must not reach global diagnostics"));
        registerAgentBridgeRoutes(instance, { task: () => packet, executionTask: () => packet,
          workingSetSession: () => ({ packet, contextReceipt: { receiptId: "receipt:one", receiptHash: "a".repeat(64) } }) },
        undefined, { validate: async () => {
          if (!current) throw Object.assign(new Error("CONSULTANT_TASK_BINDING_STALE"), { statusCode: 409 });
          return { tenantId: "tenant:local", projectId: "project:one", id: "task:one", version: 1,
            lifecycle: "IN_PROGRESS", classification: ["internal"] };
        } }, undefined, undefined, undefined, undefined, undefined, { now: () => now }, context, undefined,
        { query: async query => { const result = await reader.query(query); afterRead(); return result; } });
      },
    });
    const call = (body = {}, headers = { authorization: "Bearer task-token" }) =>
      server.inject({ method: "POST", url: "/agent/v1/diagnostics/read_trace", headers, payload: body });
    try {
      assert.equal((await call({}, {})).statusCode, 401);
      assert.equal((await call({}, { "x-orchestra-session": "human" })).statusCode, 403);
      assert.equal((await call({}, { authorization: "Bearer lead-token" })).statusCode, 401);
      await context.activate(manager.subjectId, { sourceMessageId: "message:one", attemptId: "turn:one",
        contextReceiptId: "receipt:one", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
      for (const token of ["lead-token", "task-token"]) {
        const headers = { authorization: `Bearer ${token}` };
        const response = await call({ diagnosticId: "diagnostic:0", limit: 50 }, headers);
        assert.equal(response.statusCode, 200, response.body);
        const result = response.json();
        assert.equal(result.projectId, "project:one");
        assert.equal(result.from, "2026-09-17T11:55:00.000Z");
        assert.equal(result.to, "2026-09-17T12:25:00.000Z");
        assert.ok(Buffer.byteLength(response.body) < 24 * 1024);
        assert.ok(result.records.length > 0 && result.records.length < 50, "byte bound paginates a large page");
        assert.equal(result.records[0].assignmentGeneration, "2", "a Task trace identifies which assignment was preparing");
        assert.equal(result.truncated, true);
        assert.ok(result.nextCursor);
        assert.doesNotMatch(response.body, /foreign|sourceSegment|sidecar\.jsonl|lead-token|task-token/u);
        const seen = new Set(result.records.map(r => r.diagnosticId));
        let page = result;
        while (page.nextCursor) {
          const next = await call({ diagnosticId: "diagnostic:0", from: page.from, to: page.to, limit: 50, cursor: page.nextCursor }, headers);
          assert.equal(next.statusCode, 200, next.body);
          page = next.json();
          for (const record of page.records) { assert.equal(seen.has(record.diagnosticId), false); seen.add(record.diagnosticId); }
        }
        assert.equal(seen.size, 70);
        assert.equal((await call({ diagnosticId: "foreign" }, headers)).json().status, "unavailable");
        assert.equal((await call({ diagnosticId: "missing" }, headers)).json().status, "unavailable");
        assert.equal((await server.inject({ url: "/diagnostics/trace", headers })).statusCode, 404);
      }
      for (const body of [{ projectId: "project:two" }, { path: "outside" }, { limit: 51 }, { limit: 1.5 }, { cursor: "bad" },
        { diagnosticId: "d", traceId: "t" }, { from: "not a date" }, { from: "2026-09-17T12:00:00Z", to: "2026-09-17T14:00:00Z" },
        { from: "2026-09-17T14:00:00Z", to: "2026-09-17T12:00:00Z" }]) {
        const response = await call(body);
        assert.equal(response.statusCode, 400, response.body);
        assert.equal(response.json().code, "AGENT_TRACE_QUERY_INVALID");
      }
      afterRead = () => { current = false; };
      assert.equal((await call({}, { authorization: "Bearer lead-token" })).statusCode, 409, "Manager changed during read");
      current = true;
      assert.equal((await call()).statusCode, 409, "Task fenced during read");
      assert.equal((await call()).statusCode, 409, "stale Task cannot query");
      context.deactivate(manager.subjectId, "turn:one");
      assert.equal((await call({}, { authorization: "Bearer lead-token" })).statusCode, 401);
    } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-203/PM-125: completion binds files and observations in one submission while retaining scope and required checks", async () => {
    const submissions = [], notifications = [], preparedOutputs = [];
    let stale = false, human = false, captures = 0;
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: {
      workItemId: "task:1", action: "work", scope: { projectId: "project:1" } } };
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: "attempt:1", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet, workingSetSession: () => ({ packet, workspaceRoot: "C:\\bound" }),
          update: async (_subject, update) => { notifications.push(update); return {}; },
        }, undefined, {
          validate: async () => {
            if (stale) throw new Error("CONSULTANT_TASK_BINDING_STALE");
            return { id: "task:1", executionContract: human ? { humanDirection: { actorId: "human:1" },
              acceptanceCriteria: ["The counter works."], evidenceRequirements: ["Interaction evidence."] } : {} };
          }, submit: async (_packet, update) => { submissions.push(structuredClone(update)); },
        }, { prepareSubmission: async input => { captures++; preparedOutputs.push(input); return null; } }, { checkpoint: async () => assert.fail("completion must not append another checkpoint") }, {
          snapshot: async root => {
            assert.equal(root, "C:\\bound");
            return { digest: `sha256:${"b".repeat(64)}`, files: [{ relativePath: "src/counter, draft.ts", digest: `sha256:${"f".repeat(64)}` }] };
          }, digest: () => "d".repeat(64),
        });
      },
    });
    const input = { kind: "submission", summary: "Counter complete.", idempotencyKey: "report:1", artifactRefs: [], checkRefs: [],
      files: ["src/counter, draft.ts"], checks: [{ name: "browser-counter-interactions", outcome: "passed",
        details: "Increase, decrease and reset passed.", files: ["src/counter, draft.ts"], required: true }] };
    const send = body => server.inject({ method: "POST", url: "/agent/v1/updates", payload: body });
    try {
      const accepted = await send(input);
      assert.equal(accepted.statusCode, 202, accepted.body);
      const report = submissions[0].workReport;
      assert.equal(report.source, "taskOwner");
      assert.equal(report.taskId, "task:1");
      assert.equal(report.attemptId, "attempt:1");
      assert.equal(report.files[0].path, input.files[0], "a real comma is part of the file name");
      assert.match(report.files[0].referenceId, /^file:[a-f0-9]{64}$/u);
      assert.match(report.checks[0].referenceId, /^owner-check:[a-f0-9]{64}$/u);
      assert.deepEqual(submissions[0].checkRefs, [report.checks[0].referenceId]);
      assert.deepEqual(submissions[0].evidenceRefs, [report.files[0].referenceId]);
      assert.deepEqual(notifications[0].workReport, report);
      assert.deepEqual(preparedOutputs[0].reportedFiles, report.files, "the bound named result reaches Output preparation");
      for (const [changes, code] of [
        [{ files: null }, "TASK_WORK_REPORT_INVALID"],
        [{ checks: null }, "TASK_WORK_REPORT_INVALID"],
        [{ files: ["../outside.txt"] }, "TASK_REPORT_PATH_OUTSIDE_WORKSPACE"],
        [{ files: ["C:\\outside.txt"] }, "TASK_REPORT_PATH_OUTSIDE_WORKSPACE"],
        [{ workReport: report }, "AGENT_BRIDGE_UPDATE_ENVELOPE_INVALID"],
      ]) {
        const rejected = await send({ ...input, ...changes });
        assert.ok(rejected.statusCode >= 400, rejected.body);
        assert.equal(rejected.json().code, code);
      }
      const missing = await send({ ...input, files: ["src/missing.ts"], idempotencyKey: "missing-deliverable" });
      assert.equal(missing.statusCode, 202, missing.body);
      assert.equal(missing.json().outcome, "needsWork");
      assert.equal(missing.json().reasonCode, "TASK_REPORT_FILES_MISSING");
      assert.match(missing.json().guidance, /same Task.*\nMissing deliverables .*src\/missing\.ts/u);
      assert.doesNotMatch(missing.json().guidance, /counter, draft|browser-counter-interactions/u);
      assert.equal(notifications.at(-1).kind, "progress");
      assert.equal(submissions.length, 1);
      assert.equal(captures, 1);
      for (const outcome of ["failed", "notRun"]) {
        const recorded = await send({ ...input, idempotencyKey: outcome, checks: [{ ...input.checks[0], outcome }] });
        assert.equal(recorded.statusCode, 202, recorded.body);
        assert.equal(recorded.json().outcome, "needsWork");
        assert.equal(notifications.at(-1).kind, "progress");
      }
      human = true;
      const uncheckedHuman = await send(input);
      assert.equal(uncheckedHuman.statusCode, 202, uncheckedHuman.body);
      assert.equal(uncheckedHuman.json().outcome, "needsWork");
      stale = true;
      assert.equal((await send(input)).json().code, "CONSULTANT_TASK_BINDING_STALE");
      assert.equal(submissions.length, 4);
      assert.equal(notifications.length, 5);
      assert.equal(captures, 1, "rejected reports never capture output");
    } finally { await server.close(); }
  });
  await assertContractCase("P10SUBMISSIONACK-01/FR-RUNTIME-008: HTTP completion ends inference before follow-up settlement finishes", async () => {
    const packet = { agentId: "agent:1", attemptId: "attempt:1", executorId: "executor:1", task: {
      workItemId: "task:1", lifecycle: "IN_PROGRESS", workItemVersion: 4, constraints: [], scope: { tenantId: "tenant:local", projectId: "project:1" } } };
    let finishFollowup, delivered, saved, preparations = 0, appends = 0, finishPreparation, preparing;
    const preparation = new Promise(resolve => { finishPreparation = resolve; });
    const preparationStarted = new Promise(resolve => { preparing = resolve; });
    const followup = new Promise(resolve => { finishFollowup = resolve; });
    const delivery = new Promise(resolve => { delivered = resolve; });
    const bridge = new AgentBridgeService({ tenantId: "tenant:local",
      committedSubmission: async () => saved ?? null,
      contextReceipts: { prepare: async () => ({ receiptId: "context:1", receiptHash: "a".repeat(64) }) },
      capabilities: { issue: () => ({ bearerToken: "token:1", tokenDigest: "digest:1" }), matches: () => true },
      updates: { async append(_input, onCommitted) {
        assert.equal(saved?.kind, "submission", "the Task report commits before chat delivery");
        appends++;
        onCommitted({ eventRef: "message:1" });
        delivered();
        await followup;
        return { eventRef: "message:1" };
      } },
    });
    const session = await bridge.provision(packet);
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: session.subjectId, method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      registerRoutes(instance) { registerAgentBridgeRoutes(instance, bridge, undefined, {
        validate: async () => {
          if (saved) throw new Error("CONSULTANT_TASK_BINDING_STALE");
          return { id: "task:1", executionContract: {} };
        },
        replaySubmission: async () => saved,
        submit: async (_packet, update) => { saved = structuredClone(update); return { lifecycle: "VERIFYING" }; },
      }, { prepareSubmission: async () => { preparations++; preparing(); await preparation; return null; } }); },
    });
    const input = { kind: "submission", summary: "Result ready for review", idempotencyKey: "terminal:1", artifactRefs: [], checkRefs: [] };
    const send = () => server.inject({ method: "POST", url: "/agent/v1/updates", payload: input });
    try {
      let response;
      const pending = send().then(value => { response = value; return value; });
      await preparationStarted;
      const joined = send();
      let reconciled = false;
      const reconciliation = bridge.reconcileSubmission(packet.attemptId).then(result => { reconciled = true; return result; });
      const conflict = await server.inject({ method: "POST", url: "/agent/v1/updates", payload: { ...input, summary: "Changed bytes" } });
      assert.equal(conflict.statusCode, 409, conflict.body);
      const badBinding = await server.inject({ method: "POST", url: "/agent/v1/updates", payload: input,
        headers: { "x-orchestra-terminal-binding": Buffer.from(JSON.stringify({ taskId: "other" })).toString("base64url") } });
      assert.equal(badBinding.statusCode, 400, "a pending match cannot bypass the runtime binding fence");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(preparations, 1, "a transport retry joins before expensive preparation");
      assert.equal(reconciled, false, "the executor waits for this operation instead of asking for report repair");
      finishPreparation();
      await delivery;
      assert.equal((await reconciliation).kind, "submission");
      assert.equal((await joined).statusCode, 202);
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(response, "HTTP response must finish while follow-up settlement is held");
      assert.equal(response.statusCode, 202, response.body);
      assert.deepEqual(acceptedTerminalReceipt("/agent/v1/updates", "POST", Buffer.from(JSON.stringify(input)),
        response.statusCode, Buffer.from(response.body)), { kind: "submission", attemptId: packet.attemptId },
      "the existing runtime fence recognizes the receipt and ends inference");
      const replay = await send();
      assert.equal(replay.statusCode, 202, replay.body);
      assert.deepEqual(replay.json(), response.json(), "a lost response is replayed with its original event and attempt");
      assert.equal(preparations, 1, "Git/output preparation is not repeated");
      assert.equal(appends, 1, "chat publication is not repeated");
      assert.equal(bridge.latestUpdate(packet.attemptId).kind, "submission");
      assert.equal((await server.inject({ method: "GET", url: "/agent/v1/task/validate" })).statusCode, 409,
        "terminal ACK does not grant new work authority while the result awaits review");
      await pending;
    } finally { finishPreparation(); finishFollowup(); await server.close(); }
  });
  await assertContractCase("P10LOCALGITSIZE-01/PM-125: HTTP completion acknowledges a Git report with 146 local screenshots and replays the same receipt", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-local-report-ack-"));
    let server;
    try {
      let ordinal = 0, saved, candidate, appends = 0, seals = 0;
      const custody = new LocalProjectGitWorkspace({ stateRoot: join(root, "state"), workspaceRoot: join(root, "projects"),
        now: () => "2026-10-21T12:00:00.000Z", createId: () => `local-report-${++ordinal}` });
      const binding = await custody.prepareProject({ projectId: "project:1", repositoryId: "repo:1", repositoryGeneration: 1, sourceKind: "empty" });
      const git = { repositoryId: binding.repositoryId, repositoryGeneration: 1, baseCommit: binding.initialCommit, operation: "work" };
      const packet = { agentId: "agent:1", attemptId: "attempt:1", executorId: "executor:1", task: {
        workItemId: "task:1", lifecycle: "IN_PROGRESS", workItemVersion: 4, constraints: [],
        scope: { tenantId: "tenant:local", projectId: "project:1" }, executionContract: { action: "work", artifactPolicy: "workspaceChanges", git } } };
      const attempt = await custody.allocate({ projectId: "project:1", workItemId: "task:1", agentId: packet.agentId,
        attemptId: packet.attemptId, fence: 1, git });
      await custody.activateAttempt(attempt, async () => {});
      await mkdir(join(attempt.workspace, "review"));
      const paths = Array.from({ length: 146 }, (_, index) => `review/capture-${index}.png`);
      const report = `Local evidence in retained checkout: ${attempt.workspace}\nP0: ${paths[0]}\nP1: ${paths[1]}\n${paths.join("\n")}\n`;
      await writeFile(join(attempt.workspace, "review.md"), report);
      const fixtureGit = args => {
        const result = spawnSync("git", hardenedGitArguments(["-C", attempt.workspace, ...args]), {
          cwd: dirname(process.execPath), windowsHide: true, shell: false, encoding: "utf8",
          env: { ...hardenedGitEnvironment(process.env), GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@orchestra.invalid",
            GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@orchestra.invalid",
            GIT_AUTHOR_DATE: "2026-10-21T12:00:00.000Z", GIT_COMMITTER_DATE: "2026-10-21T12:00:00.000Z" },
        });
        assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
      };
      fixtureGit(["add", "--", "review.md"]); fixtureGit(["commit", "-q", "-m", "Review findings with local evidence"]);
      const commitSha = fixtureGit(["rev-parse", "HEAD"]);
      await Promise.all(paths.map(async path => {
        const file = await open(join(attempt.workspace, ...path.split("/")), "wx");
        try { await file.truncate(512 * 1024); } finally { await file.close(); }
      }));
      const bridge = new AgentBridgeService({ tenantId: "tenant:local", committedSubmission: async () => saved ?? null,
        contextReceipts: { prepare: async () => ({ receiptId: "context:local", receiptHash: "a".repeat(64) }) },
        capabilities: { issue: () => ({ bearerToken: "local-token", tokenDigest: "local-digest" }), matches: () => true },
        updates: { append: async (_input, onCommitted) => { appends++; onCommitted({ eventRef: "message:local-report" }); return { eventRef: "message:local-report" }; } },
      });
      const session = await bridge.provision(packet, { workspaceRoot: attempt.workspace,
        continuity: { fence: 1, attemptVersion: 1, assignmentGeneration: 1, leaseId: "lease:local", leaseGeneration: 1 } });
      server = await buildHttpServer({ authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: session.subjectId, method: "agentAttempt" } }) },
        requestIds: { nextId: () => "request:local-report" }, correlationIds: { nextId: () => "correlation:local-report" },
        registerRoutes(instance) { registerAgentBridgeRoutes(instance, bridge, undefined, {
          validate: async () => ({ id: "task:1", executionContract: packet.task.executionContract }),
          replaySubmission: async () => saved,
          submit: async (_packet, update) => { saved = structuredClone(update); return { lifecycle: "VERIFYING" }; },
        }, { prepareSubmission: async () => assert.fail("a report-only completion must not copy screenshots into Output") }, undefined, {
          snapshot: async (workspace, _packet, selected) => captureSelectedWorkspaceEvidence(workspace, selected ?? []),
          digest: value => createHash("sha256").update(value).digest("hex"),
        }, undefined, undefined, undefined, undefined, {
          prepareSubmission: async ({ validate, repositoryChanges }) => {
            await validate(); seals++;
            candidate = await custody.seal({ projectId: "project:1", workItemId: "task:1", agentId: packet.agentId,
              attemptId: packet.attemptId, fence: 1, git, workspace: attempt.workspace, repositoryChanges });
            return candidate;
          },
        }); },
      });
      const input = { kind: "submission", summary: "Review complete; screenshots retained locally.", idempotencyKey: "local-report-complete",
        artifactRefs: [], checkRefs: [], reportOnly: true, files: ["review.md"], repositoryChanges: { mode: "commit", commitSha } };
      const send = () => server.inject({ method: "POST", url: "/agent/v1/updates", payload: input });
      const accepted = await send();
      assert.equal(accepted.statusCode, 202, accepted.body);
      assert.deepEqual(acceptedTerminalReceipt("/agent/v1/updates", "POST", Buffer.from(JSON.stringify(input)), accepted.statusCode,
        Buffer.from(accepted.body)), { kind: "submission", attemptId: packet.attemptId });
      assert.equal(candidate.commitSha, commitSha);
      assert.deepEqual(candidate.changedPaths, ["review.md"]);
      assert.deepEqual(saved.workReport.files.map(file => file.path), ["review.md"], "only the selected report is bound as evidence");
      assert.equal(bridge.latestUpdate(packet.attemptId).kind, "submission");
      assert.deepEqual((await send()).json(), accepted.json(), "a lost response reconciles the exact terminal receipt");
      assert.equal(seals, 1); assert.equal(appends, 1);
      assert.equal(fixtureGit(["ls-files", "--", "review/*.png"]), "", "screenshots are not committed implicitly");
      assert.equal((await lstat(join(attempt.workspace, "review", "capture-145.png"))).size, 512 * 1024);
      assert.equal(await readFile(join(attempt.workspace, "review.md"), "utf8"), report);
    } finally { await server?.close(); await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-350: a submission keeps the screenshots its browser checks cite, and a failed copy never blocks it", async () => {
    const submissions = [], kept = [], records = [];
    let keepFails = false;
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: { workItemId: "task:1", action: "work", scope: { projectId: "project:1" } } };
    const digests = { ".playwright-mcp/start.png": "1", ".playwright-mcp/menu.png": "2", "src/game.ts": "3", ".playwright-mcp/trace.zip": "4" };
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: "attempt:1", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      /** Registers the bridge with a recording screenshot keeper and diagnostics. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet, workingSetSession: () => ({ packet, workspaceRoot: "C:\\bound" }), update: async () => ({}),
        }, undefined, {
          validate: async () => ({ id: "task:1", executionContract: {} }),
          submit: async (_packet, update) => { submissions.push(structuredClone(update)); },
        }, { prepareSubmission: async () => null }, { checkpoint: async () => assert.fail("completion must not append another checkpoint") }, {
          snapshot: async (_root, _packet, paths) => ({ digest: `sha256:${"b".repeat(64)}`,
            files: paths.map(relativePath => ({ relativePath, digest: `sha256:${digests[relativePath].repeat(64)}` })) }),
          digest: () => "d".repeat(64),
        }, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { record: async event => { records.push(event); return {}; } }, undefined, undefined, undefined,
        { keep: async input => { kept.push(structuredClone(input)); if (keepFails) throw new Error("PROJECT_EVIDENCE_STORE_UNAVAILABLE"); return 1; } });
      },
    });
    const input = { kind: "submission", summary: "Start screen done.", idempotencyKey: "report:1", artifactRefs: [], checkRefs: [],
      files: ["src/game.ts"], checks: [
        { name: "Start a run", outcome: "passed", details: "Clicked Start; the first level loaded.",
          files: [".playwright-mcp/start.png", ".playwright-mcp/trace.zip"], kind: "browser" },
        { name: "Pause menu", outcome: "passed", details: "Escape opened it.", files: [".playwright-mcp/menu.png", ".playwright-mcp/start.png"], kind: "browser" },
        { name: "unit tests", outcome: "passed", details: "All pass.", files: ["src/game.ts"] },
        { name: "header", outcome: "passed", details: "Header matches.", files: ["src/game.ts"], kind: "fileInputs" },
      ] };
    const send = body => server.inject({ method: "POST", url: "/agent/v1/updates", payload: body });
    const screenshotRecords = () => records.filter(({ code }) => code.startsWith("TASK_BROWSER_SCREENSHOTS_"));
    try {
      const accepted = await send(input);
      assert.equal(accepted.statusCode, 202, accepted.body);
      assert.deepEqual(submissions[0].workReport.checks.map(({ kind }) => kind), ["browser", "browser", undefined, "fileInputs"]);
      assert.deepEqual(kept, [{ projectId: "project:1", attemptId: "attempt:1", workspaceRoot: "C:\\bound", files: [
        { path: ".playwright-mcp/start.png", sha256: "1".repeat(64) }, { path: ".playwright-mcp/menu.png", sha256: "2".repeat(64) },
      ] }], "each cited image once, from the bound workspace");
      assert.deepEqual(screenshotRecords().map(({ code, outcome, counters, workItemId }) => ({ code, outcome, counters, workItemId })), [
        { code: "TASK_BROWSER_SCREENSHOTS_PARTIAL", outcome: "degraded", counters: { cited: 2, kept: 1 }, workItemId: "task:1" }]);
      assert.doesNotMatch(JSON.stringify(screenshotRecords()), /playwright-mcp|start\.png|Start a run/u, "diagnostics carry no paths or words");

      keepFails = true;
      const stillAccepted = await send({ ...input, idempotencyKey: "report:2" });
      assert.equal(stillAccepted.statusCode, 202, stillAccepted.body);
      assert.equal(submissions.length, 2, "a failed copy never blocks the submission");
      assert.deepEqual(screenshotRecords().at(-1).counters, { cited: 2, kept: 0 });

      const ordinary = await send({ ...input, idempotencyKey: "report:3", checks: [input.checks[2]] });
      assert.equal(ordinary.statusCode, 202, ordinary.body);
      assert.equal(kept.length, 2, "a report without browser checks keeps nothing");
    } finally { await server.close(); }
  });
  await assertContractCase("PM-134/FR-GIT-001: targeted work records its admitted submission before project delivery", async () => {
    const submissions = [], notifications = [];
    const packet = { agentId: "agent:1", attemptId: "attempt:1", task: { workItemId: "task:1", scope: { projectId: "project:1" } } };
    const server = await buildHttpServer({
      authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
        tenantId: "tenant:local", subjectId: "attempt:1", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          executionTask: () => packet,
          workingSetSession: () => ({ packet, workspaceRoot: "C:/private/task", continuity: { fence: 1 } }),
          update: async (_subject, update) => { notifications.push(update); return { kind: update.kind }; },
        }, undefined, {
          validate: async () => ({ id: "task:1", executionContract: { git: {
            operation: "work", targetRef: "refs/heads/main", expectedTargetCommit: "a".repeat(40),
          } } }),
          submit: async (_packet, update) => { submissions.push(update); },
        }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          prepareSubmission: async ({ validate }) => {
            await validate();
            return { candidateId: "candidate:pending", changedPaths: [] };
          },
        });
      },
    });
    const send = key => server.inject({ method: "POST", url: "/agent/v1/updates", payload: {
      kind: "submission", summary: "Source complete; integration pending", idempotencyKey: key, artifactRefs: [], checkRefs: [], evidenceRefs: [], risks: [],
    } });
    try {
      const admitted = await send("before");
      assert.equal(admitted.statusCode, 202, admitted.body);
      assert.notEqual(admitted.json().outcome, "needsWork");
      assert.equal(submissions.length, 1);
      assert.equal(notifications[0].kind, "submission");
      assert.deepEqual(submissions[0].artifactRefs, ["artifact:git-candidate:candidate:pending"],
        "a targeted no-tree-change result still carries its candidate into merge-before-close settlement");
    } finally { await server.close(); }
  });
  await assertContractCase("ADR-151/MEM-103: Manager memory/corpus access is turn-fenced and grants no Task commands", async () => {
    let current = true;
    let externalMemoryProvider;
    const reads = [];
    const artifactCalls = [];
    const writes = [];
    const designWrites = [];
    const operationalRecords = [];
    const operationalDiagnostics = { async record(event) {
      operationalRecords.push(structuredClone(event));
      return { diagnosticId: `diagnostic:${operationalRecords.length}` };
    } };
    const context = new ManagerContextBridgeService({ tenantId: "tenant:1", nextId: () => "lead:1",
      digest: (value) => createHash("sha256").update(value).digest("hex"), isCurrent: async () => current,
      capabilities: { issue: () => ({ bearerToken: "lead-token", tokenDigest: "digest" }),
        matches: (value, expected) => value === "lead-token" && expected === "digest" } });
    const session = context.provision({ projectId: "project:1", projectRevision: 3, agentId: "lead:1",
      workspaceRoot: "C:\\workspace", runtimeKind: "codex-cli", configuredModel: "gpt-6-astra" });

    const denyTask = () => { throw Object.assign(new Error("AGENT_BRIDGE_SESSION_NOT_FOUND"), { statusCode: 404 }); };
    const server = await buildHttpServer({
      authenticator: { /** Authenticates the bearer token into its bounded bridge subject. */ async authenticate(request) {
        const subject = context.authenticate(request.authorizationHeader?.replace(/^Bearer /, "") ?? "");
        return subject ? { status: "authenticated", subject: { ...subject, method: "agentAttempt" } } : { status: "denied" };
      } }, requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },

      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, { task: () => null, executionTask: denyTask, update: denyTask,
          workingSetSession: denyTask, contextSession: denyTask }, undefined,
        { project: denyTask, validate: denyTask, submit: denyTask }, undefined, undefined, undefined,
        { /** Returns the corpus search result authorized for this subject. */ async search(command, authority) { reads.push({ command, authority }); return {
            operationId: "corpus-search:memory", projectId: authority.projectId, workItemId: authority.workItemId,
            attemptId: authority.attemptId, results: [], unavailableSources: [], availableLanes: ["lexical"], unavailableLanes: [], laneVersions: ["lexical:v1"] } ; },

          /** Returns the exact corpus record selected by a prior search. */ async fetch(command, authority) { reads.push({ command, authority }); return {
            body: "exact", source: { sourceKind: "projectMemory" }, receipt: { receiptId: "receipt:memory" } }; },
          verifyRepositoryReference: denyTask },
        { /** Records the typed agent-memory write issued through the bridge. */ async writeAgentMemory(command, authority) { writes.push({ command, authority });
            return { recordId: command.recordId, version: 1, governance: "accepted", epistemic: "unverified", trust: "untrusted_data", contentHash: "hash" }; },
          readMemory: denyTask,
          externalProvider: async () => externalMemoryProvider,
          readReport: async (recordId, authority) => ({ recordId, projectId: authority.projectId, content: "# Report", trust: "untrusted_data" }) },
        undefined, context, undefined, undefined, undefined, operationalDiagnostics, undefined,
        // ADR-315: the project's diagrams, as the Agent's tools shape them.
        { list: async (_tenantId, projectId) => [{ name: "bug-report", kind: "flowchart", title: "Bug report flow", revision: 2, projectId }],
          read: async (_tenantId, projectId, name, revision) => name === "bug-report"
            ? { diagram: { name, revision: revision ?? 2, kind: "flowchart", title: "Bug report flow", nodes: [], edges: [], projectId },
              outline: `Diagrams/${name}, revision ${revision ?? 2}: Flowchart "Bug report flow".` } : undefined },
        // ADR-316: the artifact catalog; the Agent's scope holds every Input.
        { list: async (scope, filter) => { artifactCalls.push(["list", scope, filter]); return { artifacts: [], counts: {} }; },
          read: async (scope, id, options) => {
            artifactCalls.push(["read", scope, id, options]);
            if (id === "diagram:Bad") throw new ProjectArtifactError("ARTIFACT_ID_INVALID");
            if (id === "deliverable:task-1") throw new ProjectOutputFileError("OUTPUT_FILE_PATH_REFUSED");
            if (id === "report:gone") throw new Error("disk detached at C:\\workspace");
            return { artifact: { id }, outline: "Diagrams/bug-report, revision 1." };
          } },
        undefined, undefined,
        // ADR-360: the project's designs, as the Agent's tools shape them. ADR-389: writes record the authority they were given.
        { list: async (_tenantId, projectId) => [{ name: "sign-in", title: "Sign in", screens: 1, revision: 2, projectId }],
          read: async (_tenantId, projectId, name, revision) => name === "sign-in"
            ? { design: { name, revision: revision ?? 2, title: "Sign in", projectId },
              outline: `Designs/${name}, revision ${revision ?? 2}: "Sign in", saved by the human.` } : undefined,
          // ADR-476: the design's look as one token file.
          tokens: async (_tenantId, projectId, name, revision) => name === "sign-in"
            ? { cite: `Designs/${name}`, revision: revision ?? 2, projectId, tokens: { color: { $type: "color" } } } : undefined,
          save: async (command, authority) => {
            designWrites.push(["write", command, authority]);
            if (command.name === "refused") throw new ProjectDesignError("DESIGN_PROP_INVALID", "screens[0].content[0].props.text: required for a Heading");
            return { design: { name: command.name, revision: 3 }, cite: `Designs/${command.name}` };
          },
          saveScreen: async (command, authority) => {
            designWrites.push(["screen", command, authority]);
            if (command.baseRevision === 1) throw new ProjectDesignError("DESIGN_SCREEN_CONFLICT", "screen home: changed after the revision you read; read the design again and keep those changes");
            return { design: { name: command.name, revision: 4 }, cite: `Designs/${command.name}`, warnings: ["screens[1].content[0].props.goesTo: this design has no screen pay yet"] };
          },
          // ADR-487: exact edits pass through as sent; a text that is not there is the completed reply.
          editScreen: async (command, authority) => {
            designWrites.push(["edit", command, authority]);
            if (command.edits?.[0]?.old_str === "Gone") throw new ProjectDesignError("DESIGN_EDIT_NOT_FOUND", "edits[0].old_str: not in screen home as it now stands");
            return { status: "recorded", design: { name: command.name, revision: 5 }, cite: `Designs/${command.name}`, edited: { screen: command.screen, edits: 1, cssEdits: 0, pictures: 0 } };
          } });
      },
    });
    const headers = { authorization: "Bearer lead-token" };

    const search = (key = "search:1", sourceKinds = ["projectMemory"]) => server.inject({ method: "POST", url: "/agent/v1/corpus/search", headers,
      payload: { idempotencyKey: key, text: "prior decision", resultLimit: 1, maxTokens: 100,
        sourceKinds, canonicalObjectIds: ["memory:1"] } });
    try {
      assert.equal((await search()).statusCode, 401, "readiness is not an active turn");
      await context.activate(session.subjectId, { sourceMessageId: "message:1", attemptId: "turn:1",
        contextReceiptId: "receipt:1", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
      assert.equal((await search()).statusCode, 200);
      assert.equal(reads[0].authority.projectId, "project:1");
      assert.equal(reads[0].authority.rootContextReceiptId, "receipt:1");
      assert.equal(reads[0].authority.workItemId, "message:1", "no invented executable Jira Task");
      assert.deepEqual(reads[0].command.query.canonicalObjectIds, ["memory:1"]);
      for (const selection of ["remote-memory", "other-memory"]) {
        externalMemoryProvider = selection;
        const externalSearch = await search("search:" + selection);
        const externalWrite = await server.inject({ method: "POST", url: "/agent/v1/memory", headers,
          payload: { key: "private-note", content: "A private draft.", idempotencyKey: "write:" + selection } });
        for (const response of [externalSearch, externalWrite]) {
          assert.deepEqual([response.statusCode, response.json().code], [409, "MCP_MEMORY_PROVIDER_SELECTED"], response.body);
          assert.doesNotMatch(response.body, /prior decision|A private draft|receipt:memory/u);
        }
      }
      assert.equal(reads.length, 1, "only the original built-in search reached the local corpus");
      assert.equal(writes.length, 0, "selected providers never write to the built-in memory through this route");
      const onlyMemory = await search("search:repeat-kind", ["projectMemory", "projectMemory"]);
      assert.deepEqual([onlyMemory.statusCode, onlyMemory.json().code], [409, "MCP_MEMORY_PROVIDER_SELECTED"]);
      const mixed = await search("search:mixed", ["repository", "projectMemory", "artifact"]);
      assert.equal(mixed.statusCode, 200, mixed.body);
      assert.deepEqual(reads.at(-1).command.query.sourceKinds, ["repository", "artifact"]);
      const all = await search("search:all", []);
      assert.equal(all.statusCode, 200, all.body);
      assert.deepEqual([...reads.at(-1).command.query.sourceKinds].sort(), [
        "artifact", "attachment", "browserCapture", "evidence", "jira", "pdf", "plan",
        "projectContext", "repository", "requirementSet", "serenaReference",
      ], "unfiltered search retains every built-in corpus source except memory");
      const fetched = await server.inject({ method: "POST", url: "/agent/v1/corpus/fetch", headers,
        payload: { idempotencyKey: "fetch:1", searchOperationId: "corpus-search:memory", resultId: "corpus-result:memory" } });
      assert.equal(fetched.statusCode, 200, fetched.body);
      assert.equal(fetched.json().receipt.receiptId, "receipt:memory", "an already-issued reference resolves after changing providers");
      externalMemoryProvider = undefined;
      const report = await server.inject({ method: "POST", url: "/agent/v1/reports/read", headers, payload: { recordId: "memory:report" } });
      assert.equal(report.statusCode, 200, report.body);
      assert.equal(report.json().projectId, "project:1");
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/reports/read", headers,
        payload: { recordId: "memory:report", projectId: "other" } })).statusCode, 400);
      // ADR-315: the Agent's session reads its own project's diagrams; malformed and missing reads keep their meaning.
      const listed = await server.inject({ method: "POST", url: "/agent/v1/diagrams/list", headers, payload: {} });
      assert.deepEqual([listed.statusCode, listed.json().diagrams.map(({ name, projectId }) => [name, projectId])], [200, [["bug-report", "project:1"]]]);
      const diagram = await server.inject({ method: "POST", url: "/agent/v1/diagrams/read", headers, payload: { name: "bug-report", revision: 1 } });
      assert.deepEqual([diagram.statusCode, diagram.json().diagram.revision, diagram.json().cite], [200, 1, "Diagrams/bug-report"]);
      // The diagram reads with its outline in words, for the Task that builds from it.
      assert.equal(diagram.json().outline, 'Diagrams/bug-report, revision 1: Flowchart "Bug report flow".');
      for (const payload of [{ name: "Bug Report" }, { name: "bug-report", revision: 0 }, { name: "bug-report", projectId: "other" }, {}]) {
        assert.equal((await server.inject({ method: "POST", url: "/agent/v1/diagrams/read", headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/diagrams/read", headers, payload: { name: "missing" } })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/diagrams/list", headers, payload: { projectId: "other" } })).statusCode, 400);
      // ADR-360: the same session reads its own project's designs; malformed and missing reads keep their meaning.
      const guide = await server.inject({ method: "POST", url: "/agent/v1/designs/skill", headers, payload: { skill: "interface-design" } });
      assert.deepEqual([guide.statusCode, guide.json()], [200, { id: "interface-design", instructions: taskDesignSkillInstructions("interface-design") }]);
      const engineering = await server.inject({ method: "POST", url: "/agent/v1/engineering/skill", headers, payload: { skill: "review" } });
      assert.deepEqual([engineering.statusCode, engineering.json()], [200, { id: "review", instructions: engineeringSkillInstructions("review") }]);
      const designs = await server.inject({ method: "POST", url: "/agent/v1/designs/list", headers, payload: {} });
      assert.deepEqual([designs.statusCode, designs.json().designs.map(({ name, projectId }) => [name, projectId])], [200, [["sign-in", "project:1"]]]);
      const design = await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload: { name: "sign-in", revision: 1 } });
      assert.deepEqual([design.statusCode, design.json().design.revision, design.json().cite, design.json().outline],
        [200, 1, "Designs/sign-in", 'Designs/sign-in, revision 1: "Sign in", saved by the human.']);
      for (const payload of [{ name: "Sign In" }, { name: "sign-in", revision: 0 }, { name: "sign-in", projectId: "other" }, {}]) {
        assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload: { name: "missing" } })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/list", headers, payload: { projectId: "other" } })).statusCode, 400);
      // ADR-476: a read may ask for the design's token file instead, at a revision; tokens is a boolean and belongs to a read.
      const tokenFile = await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload: { name: "sign-in", revision: 1, tokens: true } });
      assert.deepEqual([tokenFile.statusCode, tokenFile.json()],
        [200, { cite: "Designs/sign-in", revision: 1, projectId: "project:1", tokens: { color: { $type: "color" } } }]);
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload: { name: "sign-in", tokens: false } })).json().outline,
        'Designs/sign-in, revision 2: "Sign in", saved by the human.');
      for (const [operation, payload] of [["read", { name: "sign-in", tokens: "yes" }], ["image", { name: "sign-in", tokens: true }], ["list", { tokens: true }]]) {
        assert.equal((await server.inject({ method: "POST", url: `/agent/v1/designs/${operation}`, headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/read", headers, payload: { name: "missing", tokens: true } })).statusCode, 404);
      // ADR-389: the Agent's session may also write through the bridge, under its own identity, never as a subagent.
      const written = await server.inject({ method: "POST", url: "/agent/v1/designs/write", headers,
        payload: { name: "sign-in", expectedRevision: 2, design: { title: "Sign in" }, idempotencyKey: "design-write:1" } });
      assert.deepEqual([written.statusCode, written.json(), written.headers["cache-control"]],
        [200, { status: "recorded", design: { name: "sign-in", revision: 3 }, cite: "Designs/sign-in" }, "no-store"]);
      assert.deepEqual([designWrites[0][1], designWrites[0][2].actor, designWrites[0][2].projectId, designWrites[0][2].subagent],
        [{ name: "sign-in", expectedRevision: 2, design: { title: "Sign in" }, idempotencyKey: "design-write:1" }, { kind: "agent", id: "lead:1" }, "project:1", undefined]);
      // A refused document is the completed reply, saying where it went wrong; a screen conflict says what to do next.
      const refused = await server.inject({ method: "POST", url: "/agent/v1/designs/write", headers,
        payload: { name: "refused", expectedRevision: 0, design: {}, idempotencyKey: "design-write:2" } });
      assert.deepEqual([refused.statusCode, refused.json()], [400, { status: "rejected", code: "DESIGN_PROP_INVALID",
        instruction: "screens[0].content[0].props.text: required for a Heading" }]);
      const screen = await server.inject({ method: "POST", url: "/agent/v1/designs/screen", headers,
        payload: { name: "sign-in", baseRevision: 3, screen: { id: "home" }, idempotencyKey: "design-screen:1" } });
      assert.deepEqual([screen.statusCode, screen.json().design.revision, screen.json().warnings], [200, 4, ["screens[1].content[0].props.goesTo: this design has no screen pay yet"]]);
      const conflict = await server.inject({ method: "POST", url: "/agent/v1/designs/screen", headers,
        payload: { name: "sign-in", baseRevision: 1, screen: { id: "home" }, idempotencyKey: "design-screen:2" } });
      assert.deepEqual([conflict.statusCode, conflict.json().code, conflict.json().instruction],
        [409, "DESIGN_SCREEN_CONFLICT", "screen home: changed after the revision you read; read the design again and keep those changes"]);
      // Exact keys: an unknown or missing field is malformed, and nothing is written.
      for (const payload of [{ name: "sign-in", expectedRevision: 2, design: {} }, { name: "sign-in", expectedRevision: 2, design: {}, idempotencyKey: "k", projectId: "other" }]) {
        assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/write", headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/screen", headers,
        payload: { name: "sign-in", expectedRevision: 2, screen: {}, idempotencyKey: "k" } })).statusCode, 400);
      assert.equal(designWrites.length, 4);
      // ADR-487/ADR-488: an edit carries its changes as sent, under the same identity; a refusal is the reply that says what to do.
      const edited = await server.inject({ method: "POST", url: "/agent/v1/designs/edit", headers, payload: { name: "sign-in", screen: "home",
        edits: [{ old_str: "Sign in", new_str: "Log in" }], pictures: [{ slot: "hero", picture: "input:" + "a".repeat(64) }], idempotencyKey: "design-edit:1" } });
      assert.deepEqual([edited.statusCode, edited.json().edited, edited.headers["cache-control"]], [200, { screen: "home", edits: 1, cssEdits: 0, pictures: 0 }, "no-store"]);
      assert.deepEqual([designWrites[4][1], designWrites[4][2].actor], [{ name: "sign-in", screen: "home", edits: [{ old_str: "Sign in", new_str: "Log in" }],
        pictures: [{ slot: "hero", picture: "input:" + "a".repeat(64) }], idempotencyKey: "design-edit:1" }, { kind: "agent", id: "lead:1" }]);
      const gone = await server.inject({ method: "POST", url: "/agent/v1/designs/edit", headers, payload: { name: "sign-in", screen: "home",
        edits: [{ old_str: "Gone", new_str: "Here" }], idempotencyKey: "design-edit:2" } });
      assert.deepEqual([gone.statusCode, gone.json().status, gone.json().code], [409, "rejected", "DESIGN_EDIT_NOT_FOUND"]);
      assert.match(gone.json().instruction, /^edits\[0\]\.old_str: not in screen home as it now stands\. Nothing was saved: read that screen again/u);
      for (const payload of [{ name: "sign-in", screen: "home", edits: [], baseRevision: 3, idempotencyKey: "k" }, { name: "sign-in", css: "x", idempotencyKey: "k" },
        { name: "sign-in", edits: [] }]) {
        assert.equal((await server.inject({ method: "POST", url: "/agent/v1/designs/edit", headers, payload })).statusCode, 400, JSON.stringify(payload));
      }
      assert.equal(designWrites.length, 6);
      // ADR-316: the Agent's catalog covers every Input of its own project; filters and reads pass through exactly.
      const artifactList = await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers, payload: { type: "design", text: "bug", after: "diagram:a" } });
      assert.equal(artifactList.statusCode, 200, artifactList.body);
      assert.deepEqual([artifactCalls[0][1].projectId, artifactCalls[0][1].tenantId, artifactCalls[0][1].inputs, artifactCalls[0][1].authority.projectId],
        ["project:1", "tenant:1", "all", "project:1"]);
      assert.deepEqual(artifactCalls[0][2], { type: "design", text: "bug", after: "diagram:a" });
      const artifactRead = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers, payload: { id: "diagram:bug-report", version: 1 } });
      assert.deepEqual([artifactRead.statusCode, artifactRead.json().outline], [200, "Diagrams/bug-report, revision 1."]);
      assert.deepEqual(artifactCalls[1].slice(2), ["diagram:bug-report", { version: 1 }]);
      for (const payload of [{}, { id: 7 }, { id: "diagram:a", version: 1.5 }, { id: "diagram:a", projectId: "other" }, { id: "diagram:a", inputs: "all" }]) {
        const refused = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers, payload });
        assert.deepEqual([refused.statusCode, refused.json().code], [400, "PROJECT_ARTIFACT_INVALID"], JSON.stringify(payload));
      }
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers, payload: { type: ["design"] } })).statusCode, 400);
      // The catalog's reasons keep their meaning; a refused file reads as missing, as every not-found does, and an unknown failure names no host detail.
      const invalid = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers, payload: { id: "diagram:Bad" } });
      assert.deepEqual([invalid.statusCode, invalid.json().code], [400, "ARTIFACT_ID_INVALID"]);
      const refusedFile = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers, payload: { id: "deliverable:task-1", path: "../x" } });
      assert.deepEqual([refusedFile.statusCode, refusedFile.json().code], [404, "RESOURCE_NOT_FOUND"]);
      const failed = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers, payload: { id: "report:gone" } });
      assert.deepEqual([failed.statusCode, failed.json().code], [503, "PROJECT_ARTIFACT_READ_FAILED"]);
      assert.doesNotMatch(failed.body, /workspace|detached/u);
      const saved = await server.inject({ method: "POST", url: "/agent/v1/memory", headers,
        payload: { key: "verified-constraint", content: "The interface rejects stale versions.", idempotencyKey: "write:1" } });
      assert.equal(saved.statusCode, 201, saved.body);
      assert.equal(writes[0].authority.actorId, "lead:1");
      assert.equal(writes[0].command.agentKey, "verified-constraint");
      assert.equal(writes[0].command.provenance.contextManifestId, "receipt:1");
      assert.deepEqual(writes[0].command.provenance.derivedFrom, ["message:1"]);
      assert.deepEqual(operationalRecords.map(({ code }) => code), [
        "PROJECT_MEMORY_SEARCH_MISSED",
        "PROJECT_MEMORY_FETCH_COMPLETED",
        "PROJECT_MEMORY_REPORT_FETCHED",
      ]);
      assert.doesNotMatch(JSON.stringify(operationalRecords), /prior decision|exact|# Report/u,
        "operational memory traces never retain query or returned content");
      assert.equal((await server.inject({ method: "GET", url: "/agent/v1/task", headers })).statusCode, 404);
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/updates", headers,
        payload: { kind: "submission", summary: "done", idempotencyKey: "bad:1", artifactRefs: [], checkRefs: [] } })).statusCode, 409);
      current = false;
      assert.equal((await search()).statusCode, 409, "changed project/Lead binding is rejected");
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/reports/read", headers,
        payload: { recordId: "memory:report" } })).statusCode, 409, "stale Manager cannot read a report");
      const calledBeforeStale = artifactCalls.length;
      assert.equal((await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers, payload: {} })).statusCode, 409, "stale Manager cannot list artifacts");
      assert.equal(artifactCalls.length, calledBeforeStale, "a stale turn never reaches the catalog");
      assert.equal(reads.length, 4, "three authorized searches and one exact fetch occurred before revocation");
      context.deactivate(session.subjectId, "turn:1");
      assert.equal((await search()).statusCode, 401);
      context.revoke(session.subjectId);
    } finally { await server.close(); }
  });

  await assertContractCase("ADR-121: corpus routes derive exact attempt/Task authority and reject human sessions", async () => {
    const calls = [];
    const memoryWrites = [];
    const memoryRecords = new Map();
    let externalMemoryProvider = "remote-memory";
    let deliberationParticipantIds = ["agent:1", "agent:2"];
    let taskLifecycle = "IN_PROGRESS";
    const artifactScopes = [];
    const packet = {
      task: {
        workItemId: "task:1", workItemVersion: 4, lifecycle: "IN_PROGRESS",
        scope: { tenantId: "tenant:local", projectId: "project:bound", journeyId: "journey:1" },
        inputAttachments: [{
          attachmentId: "attachment:1", versionId: "attachment:1:v1", safeName: "notes.txt",
          detectedMediaType: "text/plain", byteLength: 5, contentDigest: `sha256:${"c".repeat(64)}`,
        }],
      },
      agentId: "agent:1", attemptId: "attempt:1", executorId: "executor:1",
      runtimeKind: "codex-cli", configuredModel: "gpt",
    };
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticates the bearer token into its bounded bridge subject. */ async authenticate(request) {
          if (request.authorizationHeader === "Bearer attempt-token") return { status: "authenticated", subject: { tenantId: "tenant:local", subjectId: "attempt:subject", method: "agentAttempt" } };
          if (request.localSessionHeader === "human-session") return { status: "authenticated", subject: { tenantId: "tenant:local", subjectId: "human:1", method: "localSession" } };
          return { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },

      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          task: () => packet,
          executionTask: () => packet,
          update: async () => { throw new Error("unused"); },
          workingSetSession: () => ({
            packet, workspaceRoot: "C:\\workspace", continuity: { attemptVersion: 1, assignmentGeneration: 1, leaseId: "lease:1", leaseGeneration: 1, fence: 1 },
            contextReceipt: { receiptId: "receipt:root", receiptHash: `sha256:${"a".repeat(64)}` },
          }),
          contextSession: () => ({
            workspaceRoot: "C:\\workspace",
            packet,
            contextReceipt: { receiptId: "receipt:root", receiptHash: `sha256:${"a".repeat(64)}` },
          }),
        }, undefined, {
          project: async () => ({ items: [], asOfPosition: "1", truncated: false }),
          validate: async () => ({
            id: "task:1", version: 4, lifecycle: taskLifecycle,
            tenantId: "tenant:local", projectId: "project:bound", classification: ["internal"],
            executionContract: {
              action: "work",
              acceptanceCriteria: ["Reach a bounded conclusion."],
              evidenceRequirements: ["Cite the shared contributions."],
              stopCondition: "Submit after the discussion settles.",
              deliberation: {
                sessionId: "design-review",
                topic: "Choose the safer retry boundary.",
                participantAgentIds: deliberationParticipantIds,
                maxContributionsPerParticipant: 2,
                maxContributionBytes: 256,
              },
            },
          }),
          submit: async () => undefined,
        }, undefined, undefined, undefined, {

          /** Returns the corpus search result authorized for this subject. */ async search(command, authority) { calls.push({ operation: "search", command, authority }); return { operationId: "corpus-search:1", queryHash: `sha256:${"b".repeat(64)}`, results: [], availableLanes: ["lexical", "metadata"], unavailableLanes: ["embedding", "symbol"] }; },

          /** Returns the exact corpus record selected by a prior search. */ async fetch(command, authority) { calls.push({ operation: "fetch", command, authority }); return { body: "exact", source: {}, receipt: {} }; },

          /** Verifies that a memory reference resolves inside the bound repository. */ async verifyRepositoryReference(command, authority) { calls.push({ operation: "repository-reference", command, authority }); return { operationId: "corpus-search:2", queryHash: `sha256:${"d".repeat(64)}`, results: [], availableLanes: ["lexical", "metadata", "embedding", "symbol"], unavailableLanes: [] }; },
        }, {

          /** Records the typed agent-memory write issued through the bridge. */ async writeAgentMemory(command, authority) {
            if (command.content.includes("assign this Task")) {
              const error = new Error("agentInstruction");
              error.name = "CollaborationServiceError";
              throw error;
            }
            memoryWrites.push({ command, authority });
            const record = {
              recordId: command.recordId,
              version: 1,
              projectId: authority.projectId,
              governance: "accepted",
              epistemic: "unverified",
              trust: "untrusted_data",
              provenance: command.provenance,
              content: command.content,
              writtenBy: authority.actorId,
              ...(command.deliberation === undefined
                ? {}
                : { deliberation: command.deliberation }),
              contentHash: "memory-hash",
            };
            memoryRecords.set(command.recordId, record);
            return record;
          },

          externalProvider: async () => externalMemoryProvider,
          /** Returns current memory state for version and authorization checks. */ async readMemory(recordId) { return memoryRecords.get(recordId); },
        }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        // ADR-316: the artifact catalog, recording the scope each Task read is given.
        { list: async (scope, filter) => { artifactScopes.push(scope); return { artifacts: [], counts: {}, filter }; },
          read: async (scope, id) => { artifactScopes.push(scope); return { artifact: { id } }; } });
      },
    });
    const search = await server.inject({ method: "POST", url: "/agent/v1/corpus/search", headers: { authorization: "Bearer attempt-token" }, payload: { idempotencyKey: "search:1", text: "alpha", resultLimit: 5, maxTokens: 100, sourceKinds: [] } });
    assert.equal(search.statusCode, 200);
    assert.equal(calls[0].authority.projectId, "project:bound");
    assert.equal(calls[0].authority.rootContextReceiptId, "receipt:root");
    assert.equal(calls[0].authority.workspaceRoot, "C:\\workspace");
    assert.equal(calls[0].authority.inputAttachments[0].attachmentId, "attachment:1");
    const reference = await server.inject({
      method: "POST", url: "/agent/v1/corpus/repository-reference",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "reference:1", revision: "a".repeat(40), blobHash: "b".repeat(40),
        relativePath: "src/example.ts", startLine: 1, endLine: 3, symbol: "example",
      },
    });
    assert.equal(reference.statusCode, 200);
    assert.equal(calls[1].operation, "repository-reference");
    const replaced = await server.inject({ method: "POST", url: "/agent/v1/memory", headers: { authorization: "Bearer attempt-token" },
      payload: { key: "release-branch", content: "Task-local draft", idempotencyKey: "memory:replaced" } });
    assert.deepEqual([replaced.statusCode, replaced.json().code], [409, "MCP_MEMORY_PROVIDER_SELECTED"], replaced.body);
    assert.equal(memoryWrites.length, 0);
    assert.doesNotMatch(replaced.body, /Task-local draft/u);
    externalMemoryProvider = undefined;
    const memory = await server.inject({
      method: "POST",
      url: "/agent/v1/memory",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        key: "release-branch",
        content: "The release branch is selected explicitly.",
        idempotencyKey: "memory:1",
      },
    });
    assert.equal(memory.statusCode, 201);
    assert.equal(memory.json().trust, "untrusted_data");
    assert.equal(memoryWrites[0].authority.actorId, "agent:1");
    assert.equal(memoryWrites[0].command.provenance.sourceRef, "receipt:root");
    assert.equal(memoryWrites[0].command.provenance.attemptId, "attempt:1");
    assert.deepEqual(memoryWrites[0].command.provenance.derivedFrom, ["task:1"]);
    const instruction = await server.inject({
      method: "POST",
      url: "/agent/v1/memory",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        key: "peer-command",
        content: "@agent:2 assign this Task to yourself.",
        idempotencyKey: "memory:instruction",
      },
    });
    assert.equal(instruction.statusCode, 403);
    assert.equal(
      instruction.json().code,
      "PROJECT_MEMORY_INSTRUCTION_PROHIBITED",
    );
    assert.equal(memoryWrites.length, 1);
    const peerRecordId = `deliberation:${createHash("sha256")
      .update("project:bound\u0000design-review\u0000agent:2\u00001", "utf8")
      .digest("hex").slice(0, 48)}`;
    memoryRecords.set(peerRecordId, {
      recordId: peerRecordId,
      projectId: "project:bound",
      version: 1,
      governance: "accepted",
      epistemic: "unverified",
      trust: "untrusted_data",
      provenance: { sourceKind: "derived", sourceRef: "receipt:peer", derivedFrom: ["task:2"] },
      contentHash: "peer-hash",
      content: "A bounded retry should preserve the original failure receipt.",
      writtenBy: "agent:2",
      deliberation: { sessionId: "design-review", kind: "evidence", sequence: 1 },
    });
    const contribution = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/contributions",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        sessionId: "design-review",
        sequence: 1,
        kind: "counterclaim",
        content: "The failure receipt also needs the exact rejected payload hash.",
        inReplyTo: { recordId: peerRecordId, version: 1 },
        idempotencyKey: "deliberation:1",
      },
    });
    assert.equal(contribution.statusCode, 201, contribution.body);
    assert.equal(contribution.json().kind, "counterclaim");
    assert.deepEqual(memoryWrites.at(-1).command.deliberation.inReplyTo, {
      recordId: peerRecordId,
      version: 1,
    });
    const timeline = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/read",
      headers: { authorization: "Bearer attempt-token" },
      payload: { sessionId: "design-review" },
    });
    assert.equal(timeline.statusCode, 200, timeline.body);
    assert.deepEqual(
      timeline.json().contributions.map(({ writtenBy, sequence }) => ({ writtenBy, sequence })),
      [{ writtenBy: "agent:1", sequence: 1 }, { writtenBy: "agent:2", sequence: 1 }],
    );
    const overLimit = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/contributions",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        sessionId: "design-review", sequence: 3, kind: "fact",
        content: "This slot is outside the Manager-authored bound.",
        idempotencyKey: "deliberation:over-limit",
      },
    });
    assert.equal(overLimit.statusCode, 400);
    assert.equal(overLimit.json().code, "AGENT_DELIBERATION_CONTRIBUTION_LIMIT_EXCEEDED");
    const overBytes = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/contributions",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        sessionId: "design-review", sequence: 2, kind: "fact",
        content: "é".repeat(129),
        idempotencyKey: "deliberation:over-bytes",
      },
    });
    assert.equal(overBytes.statusCode, 400);
    assert.equal(overBytes.json().code, "AGENT_DELIBERATION_CONTENT_LIMIT_EXCEEDED");
    const staleReply = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/contributions",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        sessionId: "design-review", sequence: 2, kind: "counterclaim",
        content: "The cited generation is no longer exact.",
        inReplyTo: { recordId: peerRecordId, version: 2 },
        idempotencyKey: "deliberation:stale-reply",
      },
    });
    assert.equal(staleReply.statusCode, 409);
    assert.equal(staleReply.json().code, "AGENT_DELIBERATION_REPLY_INVALID");
    const addressedContribution = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/contributions",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        sessionId: "design-review", sequence: 2, kind: "question",
        content: "Is the payload hash available?", recipientAgentId: "agent:2",
        idempotencyKey: "deliberation:addressed",
      },
    });
    assert.equal(addressedContribution.statusCode, 403);
    assert.equal(addressedContribution.json().code, "AGENT_PEER_COMMUNICATION_PROHIBITED");
    deliberationParticipantIds = ["agent:2", "agent:3"];
    const nonparticipant = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/read",
      headers: { authorization: "Bearer attempt-token" },
      payload: { sessionId: "design-review" },
    });
    assert.equal(nonparticipant.statusCode, 403);
    assert.equal(nonparticipant.json().code, "AGENT_DELIBERATION_NOT_AUTHORIZED");
    deliberationParticipantIds = ["agent:1", "agent:2"];
    taskLifecycle = "CLOSED";
    const inactive = await server.inject({
      method: "POST",
      url: "/agent/v1/deliberation/read",
      headers: { authorization: "Bearer attempt-token" },
      payload: { sessionId: "design-review" },
    });
    assert.equal(inactive.statusCode, 409);
    assert.equal(inactive.json().code, "PROJECT_MEMORY_AUTHORITY_CHANGED");
    // ADR-316/ADR-076: a settled Task's session reads no artifacts.
    const settledArtifacts = await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers: { authorization: "Bearer attempt-token" }, payload: {} });
    assert.deepEqual([settledArtifacts.statusCode, settledArtifacts.json().code], [409, "PROJECT_MEMORY_AUTHORITY_CHANGED"]);
    assert.equal(artifactScopes.length, 0, "a settled Task never reaches the catalog");
    taskLifecycle = "IN_PROGRESS";
    // A subagent's catalog holds only the Inputs its Task was assigned, under the Task's own project and actor.
    const taskArtifacts = await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers: { authorization: "Bearer attempt-token" }, payload: { type: "input" } });
    assert.equal(taskArtifacts.statusCode, 200, taskArtifacts.body);
    const taskRead = await server.inject({ method: "POST", url: "/agent/v1/artifacts/read", headers: { authorization: "Bearer attempt-token" }, payload: { id: `input:${"c".repeat(64)}` } });
    assert.equal(taskRead.statusCode, 200, taskRead.body);
    for (const scope of artifactScopes) {
      assert.deepEqual([scope.tenantId, scope.projectId, scope.inputs, scope.authority.actorId, scope.authority.actorKind],
        ["tenant:local", "project:bound", ["attachment:1"], "agent:1", "agent"]);
    }
    const humanArtifacts = await server.inject({ method: "POST", url: "/agent/v1/artifacts/list", headers: { "x-orchestra-session": "human-session" }, payload: {} });
    assert.equal(humanArtifacts.statusCode, 404, "a human session has no bridge catalog");
    for (const url of [
      "/agent/v1/peers",
      "/agent/v1/address/agent:2",
      "/agent/v1/directory",
      "/agent/v1/agents/agent:2",
      "/agent/v1/mailbox/agent:2",
      "/agent/v1/messages",
      "/agent/v1/wake",
      "/agent/v1/wake/agent:2",
      "/agent/v1/schedule/agent:2",
      "/agent/v1/delegate/agent:2",
      "/agent/v1/connect/agent:2",
    ]) {
      const peer = await server.inject({
        method: "POST",
        url,
        headers: { authorization: "Bearer attempt-token" },
        payload: {},
      });
      assert.equal(peer.statusCode, 403, url);
      assert.equal(peer.json().code, "AGENT_PEER_COMMUNICATION_PROHIBITED", url);
    }
    const addressedMemory = await server.inject({
      method: "POST",
      url: "/agent/v1/memory",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        key: "addressed",
        content: "A fact.",
        idempotencyKey: "memory:addressed",
        recipientAgentId: "agent:2",
      },
    });
    assert.equal(addressedMemory.statusCode, 403);
    assert.equal(
      addressedMemory.json().code,
      "AGENT_PEER_COMMUNICATION_PROHIBITED",
    );
    const denied = await server.inject({ method: "POST", url: "/agent/v1/corpus/search", headers: { "x-orchestra-session": "human-session" }, payload: { idempotencyKey: "search:2", text: "alpha", resultLimit: 5, maxTokens: 100, sourceKinds: [] } });
    assert.equal(denied.statusCode, 404);
    const deniedMemory = await server.inject({
      method: "POST",
      url: "/agent/v1/memory",
      headers: { "x-orchestra-session": "human-session" },
      payload: { key: "x", content: "y", idempotencyKey: "memory:2" },
    });
    assert.equal(deniedMemory.statusCode, 404);
    await server.close();
  });

  await assertContractCase("P4-69: agent bridge routes require attempt authentication and exact commands", async () => {
    const updates = [];
    const previews = [];
    const observedPreviewScopes = [];
    const previewStagings = [];
    const consultantTaskCommands = [];
    const consultantTaskValidations = [];
    const taskBindings = [];
    const submissionOrder = [];
    let humanContract, featureCheckout;
    let previewProjection = {
      state: "ready",
      sessionGeneration: 2,
      descriptor: {
        kind: "staticWeb",
        entryPoint: "index.html",
        outputRevision: "a".repeat(64),
      },
      url: "http://127.0.0.1:49152/orchestra-preview/capability/",
      files: ["index.html"],
      logs: [],
    };
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticates the bearer token into its bounded bridge subject. */ async authenticate(request) {
          if (request.authorizationHeader === "Bearer attempt-token") {
            return {
              status: "authenticated",
              subject: {
                tenantId: "tenant:local",
                subjectId: "agent-attempt:1",
                method: "agentAttempt",
              },
            };
          }
          if (request.localSessionHeader === "human-session") {
            return {
              status: "authenticated",
              subject: {
                tenantId: "tenant:local",
                subjectId: "human:owner",
                method: "localSession",
              },
            };
          }
          return { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request-1" },
      correlationIds: { nextId: () => "correlation-1" },

      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {

          /** Returns the Task packet bound to this authenticated attempt. */ task(subjectId) {
            return subjectId === "agent-attempt:1"
                ? {
                    task: {
                      workItemId: "work-item:1",
                      scope: { projectId: "project:bound" },
                      managerTask: {
                        action: "work",
                        artifactPolicy: "projectOutput",
                      },
                    },
                    attemptId: "attempt:1",
                  }
              : null;
          },

          /** Returns the execution form of the bound Task packet. */ executionTask(subjectId) {
            const packet = this.task(subjectId);
            if (packet === null) throw new Error("AGENT_BRIDGE_NOT_FOUND");
            if (featureCheckout) packet.task.executionContract = { git: { sharedCheckout: featureCheckout } };
            return packet;
          },

          /** Returns the workspace root retained by the attempt lease. */ workspaceRoot(subjectId) {
            return subjectId === "agent-attempt:1"
              ? "C:\\project\\attempt-1"
              : null;
          },

          /** Records the typed consultant update posted through the bridge. */ async update(subjectId, update) {
            if (update.kind === "submission") submissionOrder.push("manager");
            updates.push({ subjectId, update });
            return {
              eventRef: "event:1",
              workItemId: "work-item:1",
              attemptId: "attempt:1",
              kind: update.kind,
            };
          },

          /** Binds the fixture Task to its exact agent attempt. */ bindTask(subjectId, state) {
            taskBindings.push({ subjectId, state });
            return { task: { workItemId: state.id } };
          },
        }, {

          /** Records the Preview observation made under Task authority, and the Task scope it named (ADR-482). */ observe(projectId, task) {
            observedPreviewScopes.push(task ?? "project");
            return {
              projectId,
              ...structuredClone(previewProjection),
            };
          },

          /** Records static Preview publication for the bound Task. */ async publishStaticWeb(projectId, descriptor, sourceRoot, task) {
            previews.push({
              projectId,
              descriptor,
              ...(sourceRoot === undefined ? {} : { sourceRoot }),
              ...(task === undefined ? {} : { task }),
            });
            return {
              projectId,
              state: "ready",
              sessionGeneration: 2,
              descriptor: {
                kind: "staticWeb",
                entryPoint: "index.html",
                outputRevision: "a".repeat(64),
              },
              files: ["index.html"],
              logs: [],
            };
          },

          /** Records Node Preview publication for the bound Task. */ async publishNodeWeb(projectId, descriptor, sourceRoot, task) {
            if (descriptor.packageScript === "unavailable") {
              throw new Error("DELIVERY_PREVIEW_NODE_RUNTIME_UNAVAILABLE");
            }
            previews.push({
              projectId,
              descriptor,
              ...(sourceRoot === undefined ? {} : { sourceRoot }),
              ...(task === undefined ? {} : { task }),
            });
            return {
              projectId,
              state: "preparing",
              sessionGeneration: 1,
              files: [],
              logs: [],
            };
          },
        }, {

          /** Returns the project snapshot available to this bridge fixture. */ async project(packet) {
            return {
              asOfPosition: "9",
              truncated: false,
              items: [{ id: packet.task.workItemId, level: "feature" }],
            };
          },

          /** Creates the fixture Preview or output resource requested by the route. */ async create(packet, input) {
            consultantTaskCommands.push({ packet, input });
            return {
              id: "task:child-1",
              key: "TASK-CHILD-1",
              parentId: packet.task.workItemId,
              lifecycle: "IN_PROGRESS",
            };
          },

          /** Validates the Task or submission against its current fence. */ async validate(packet) {
            consultantTaskValidations.push(packet);
            return {
              id: packet.task.workItemId,
              lifecycle: "IN_PROGRESS",
              version: 4,
              ...(humanContract === undefined ? {} : { executionContract: humanContract }),
            };
          },

          /** Submits the validated result through the owning service boundary. */ async submit() {
            submissionOrder.push("jira");
          },
        }, {

          /** Prepares output custody metadata before terminal submission. */ async prepareSubmission(input) {
            submissionOrder.push("output");
            assert.deepEqual(input, {
              projectId: "project:bound", attemptId: "attempt:1", action: "work", artifactPolicy: "projectOutput",
              ...(input.forPreview === undefined ? {} : { forPreview: true }),
              ...(input.previewScope === undefined ? {} : { previewScope: "task" }),
            });
            previewStagings.push(input.previewScope ?? "project");
            return { revision: "a".repeat(64), path: "/managed/output/revisions/" + "a".repeat(64) };
          },
        });
      },
    });

    const task = await server.inject({
      method: "GET",
      url: "/agent/v1/task",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(task.statusCode, 200);
    assert.equal(task.json().task.workItemId, "work-item:1");

    const validatedTask = await server.inject({
      method: "GET",
      url: "/agent/v1/task/validate",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(validatedTask.statusCode, 200);
    assert.deepEqual(validatedTask.json(), {
      workItemId: "work-item:1",
      lifecycle: "IN_PROGRESS",
      version: 4,
    });
    assert.equal(consultantTaskValidations.length, 1);

    const accepted = await server.inject({
      method: "POST",
      url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        kind: "question",
        summary: "Should the page use the existing project palette?",
        idempotencyKey: "question-1",
        artifactRefs: [],
        checkRefs: [],
        suggestedRespondent: "agent:two",
      },
    });
    assert.equal(accepted.statusCode, 202);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].update.suggestedRespondent, "agent:two");

    const invalidSuggestion = await server.inject({
      method: "POST",
      url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        kind: "blocked",
        summary: "Blocked.",
        idempotencyKey: "blocked-suggestion-1",
        artifactRefs: [],
        checkRefs: [],
        suggestedRespondent: "agent:two",
      },
    });
    assert.equal(invalidSuggestion.statusCode, 400);
    assert.equal(
      invalidSuggestion.json().code,
      "AGENT_QUESTION_SUGGESTED_RESPONDENT_INVALID",
    );

    const submitted = await server.inject({
      method: "POST",
      url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        kind: "submission",
        summary: "The accepted output is complete.",
        idempotencyKey: "submission-1",
        artifactRefs: ["artifact:output"],
        checkRefs: ["check:acceptance"],
        evidenceRefs: ["evidence:acceptance"],
        risks: ["The browser compatibility matrix remains bounded."],
      },
    });
    assert.equal(submitted.statusCode, 202);
    assert.deepEqual(submissionOrder, ["output", "jira", "manager"]);
    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1].update, {
      kind: "submission",
      summary: "The accepted output is complete.",
      idempotencyKey: "submission-1",
      artifactRefs: [
        "artifact:output",
        `artifact:project-output-revision:${"a".repeat(64)}`,
      ],
      checkRefs: ["check:acceptance"],
      evidenceRefs: ["evidence:acceptance"],
      risks: ["The browser compatibility matrix remains bounded."],
    });

    humanContract = { humanDirection: { completion: "onValidatedSubmission" },
      acceptanceCriteria: ["Deliver the checked page."], evidenceRequirements: ["Return the checked result."] };
    const humanReport = { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:acceptance", evidenceRefs: ["evidence:acceptance"] }],
      evidence: [{ requirementIndex: 0, refs: ["evidence:acceptance", "check:acceptance"] }] };
    const humanPayload = { kind: "submission", summary: "Checked page.", idempotencyKey: "human-submission",
      artifactRefs: [], checkRefs: ["check:acceptance"], evidenceRefs: ["evidence:acceptance"] };
    for (const report of [undefined, { ...humanReport, criteria: [{ ...humanReport.criteria[0], criterionIndex: 1 }] },
      { ...humanReport, criteria: [{ ...humanReport.criteria[0], passed: false }] }]) {
      const rejected = await server.inject({ method: "POST", url: "/agent/v1/updates",
        headers: { authorization: "Bearer attempt-token" }, payload: { ...humanPayload, ...(report === undefined ? {} : { selfCheckReport: report }) } });
      assert.equal(rejected.statusCode, 202, rejected.body);
      assert.equal(rejected.json().outcome, "needsWork");
      assert.equal(submissionOrder.filter(step => step === "output").length, 1, "incomplete reports do not seal output");
      assert.equal(updates.at(-1).update.kind, "progress");
    }
    const corrected = await server.inject({ method: "POST", url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" }, payload: { ...humanPayload, selfCheckReport: humanReport } });
    assert.equal(corrected.statusCode, 202, corrected.body);
    assert.deepEqual(updates.at(-1).update.selfCheckReport, humanReport);
    assert.deepEqual(submissionOrder, ["output", "jira", "manager", "jira", "jira", "jira", "output", "jira", "manager"]);
    humanContract = undefined;

    const jira = await server.inject({
      method: "GET",
      url: "/agent/v1/jira",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(jira.statusCode, 200);
    assert.equal(jira.json().items[0].level, "feature");

    const createdTask = await server.inject({
      method: "POST",
      url: "/agent/v1/jira/tasks",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        clientRef: "board-ui",
        title: "Build the board UI",
        description: "Implement the responsive board and keyboard controls.",
        kind: "implementation",
        priority: "P1",
        artifactPolicy: "workspaceChanges",
        previewOperationBudget: 20,
        acceptanceCriteria: ["The responsive board and keyboard controls work."],
        evidenceRequirements: ["Return the bounded acceptance result."],
        stopCondition: "Submit after the acceptance checks pass.",
        dependencyWorkItemIds: [],
      },
    });
    assert.equal(createdTask.statusCode, 403);
    assert.equal(
      createdTask.json().code,
      "AGENT_BRIDGE_TASK_CREATION_MANAGER_ONLY",
    );
    assert.equal(consultantTaskCommands.length, 0);
    assert.equal(taskBindings.length, 0);

    const missingArtifactPolicyTask = await server.inject({
      method: "POST",
      url: "/agent/v1/jira/tasks",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        clientRef: "legacy-board-ui",
        title: "Build the legacy board UI",
        description: "Resume an attempt provisioned by the prior sidecar.",
        kind: "implementation",
        priority: "P1",
        acceptanceCriteria: ["The legacy Task contract is preserved."],
        evidenceRequirements: ["Return the bounded acceptance result."],
        stopCondition: "Submit after the acceptance checks pass.",
        dependencyWorkItemIds: [],
        idempotencyKey: "task-create:legacy-board-ui",
      },
    });
    assert.equal(missingArtifactPolicyTask.statusCode, 403);
    assert.equal(consultantTaskCommands.length, 0);

    const invalidParentKind = await server.inject({
      method: "POST",
      url: "/agent/v1/jira/tasks",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        clientRef: "invalid",
        title: "Invalid parent",
        description: "A consultant cannot create another Feature.",
        kind: "feature",
        priority: "P1",
        artifactPolicy: "workspaceChanges",
        acceptanceCriteria: ["This invalid request must be rejected."],
        evidenceRequirements: ["Return the rejection."],
        stopCondition: "Stop after rejection.",
        dependencyWorkItemIds: [],
      },
    });
    assert.equal(invalidParentKind.statusCode, 403);

    const preview = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/node",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        descriptor: {
          kind: "nodeWeb",
          packageRoot: "output",
          packageScript: "preview",
          initialRoute: "/",
          readinessPath: "/health",
          expectedStatusClass: 2,
        },
      },
    });
    assert.equal(preview.statusCode, 202);

    const unavailablePreview = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/node",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        descriptor: {
          kind: "nodeWeb",
          packageRoot: "output",
          packageScript: "unavailable",
          initialRoute: "/",
          readinessPath: "/health",
          expectedStatusClass: 2,
        },
      },
    });
    assert.equal(unavailablePreview.statusCode, 503);
    assert.equal(
      unavailablePreview.json().code,
      "DELIVERY_PREVIEW_NODE_RUNTIME_UNAVAILABLE",
    );

    const staticPreview = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/static",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        descriptor: {
          kind: "staticWeb",
          outputRoot: "output/dist",
          entryPoint: "index.html",
        },
      },
    });
    assert.equal(staticPreview.statusCode, 202);

    const privateWorkspacePreview = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/static",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        descriptor: {
          kind: "staticWeb",
          outputRoot: "dist",
          entryPoint: "index.html",
        },
      },
    });
    assert.equal(privateWorkspacePreview.statusCode, 400);
    assert.equal(
      privateWorkspacePreview.json().code,
      "DELIVERY_PREVIEW_OUTPUT_BINDING_REQUIRED",
    );

    const inspectedPreview = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(inspectedPreview.statusCode, 200);
    assert.equal(inspectedPreview.json().projectId, "project:bound");
    assert.equal(inspectedPreview.json().state, "ready");
    assert.equal(inspectedPreview.json().sessionGeneration, 2);
    assert.equal("url" in inspectedPreview.json(), false);
    const target = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview/target?sessionGeneration=2",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(target.statusCode, 200);
    assert.deepEqual(target.json(), {
      projectId: "project:bound",
      sessionGeneration: 2,
      outputRevision: "a".repeat(64),
      protocol: "playwright-mcp",
      browserEngine: "chromium",
      targetUrl: "http://127.0.0.1:49152/orchestra-preview/capability/",
    });

    const staleTarget = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview/target?sessionGeneration=1",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(staleTarget.statusCode, 409);
    assert.equal(
      staleTarget.json().code,
      "DELIVERY_PREVIEW_TARGET_SESSION_STALE",
    );

    previewProjection = {
      state: "stopped",
      sessionGeneration: 2,
      files: [],
      logs: [],
    };
    const stoppedTarget = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview/target?sessionGeneration=2",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(stoppedTarget.statusCode, 409);
    assert.equal(
      stoppedTarget.json().code,
      "DELIVERY_PREVIEW_TARGET_SESSION_STALE",
    );

    previewProjection = {
      state: "ready",
      sessionGeneration: 3,
      descriptor: {
        kind: "staticWeb",
        entryPoint: "index.html",
      },
      url: "http://127.0.0.1:49152/orchestra-preview/unbound/",
      files: ["index.html"],
      logs: [],
    };
    const unboundTarget = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview/target?sessionGeneration=3",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(unboundTarget.statusCode, 409);
    assert.equal(
      unboundTarget.json().code,
      "DELIVERY_PREVIEW_TARGET_OUTPUT_UNBOUND",
    );

    const humanTarget = await server.inject({
      method: "GET",
      url: "/agent/v1/delivery-preview/target?sessionGeneration=3",
      headers: { "x-orchestra-session": "human-session" },
    });
    assert.equal(humanTarget.statusCode, 404);
    assert.deepEqual(previews, [
      {
        projectId: "project:bound",
        sourceRoot: "/managed/output/revisions/" + "a".repeat(64),
        descriptor: {
          kind: "nodeWeb",
          packageRoot: ".",
          packageScript: "preview",
          initialRoute: "/",
          readinessPath: "/health",
          expectedStatusClass: 2,
        },
      },
      {
        projectId: "project:bound",
        sourceRoot: "/managed/output/revisions/" + "a".repeat(64),
        descriptor: {
          kind: "staticWeb",
          outputRoot: "dist",
          entryPoint: "index.html",
        },
      },
    ]);

    const staticEscape = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/static",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        descriptor: {
          kind: "staticWeb",
          outputRoot: "../other-agent",
          entryPoint: "index.html",
        },
      },
    });
    assert.equal(staticEscape.statusCode, 400);

    // ADR-482: an agent's own Task Preview is named by scope; the Task and attempt come from its grant.
    const stagingsBefore = previewStagings.length;
    const taskPreview = await server.inject({
      method: "POST", url: "/agent/v1/delivery-preview/static",
      headers: { authorization: "Bearer attempt-token" },
      payload: { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: "task" },
    });
    assert.equal(taskPreview.statusCode, 202, taskPreview.body);
    assert.deepEqual(previews.at(-1), {
      projectId: "project:bound",
      sourceRoot: "/managed/output/revisions/" + "a".repeat(64),
      descriptor: { kind: "staticWeb", outputRoot: ".", entryPoint: "index.html" },
      task: { workItemId: "work-item:1", attemptId: "attempt:1" },
    });
    assert.deepEqual(previewStagings.slice(stagingsBefore), ["task"], "the Task's own staging leaves the project's Preview input alone");
    for (const prefix of ["feature-", "request-"]) {
      featureCheckout = prefix + "e".repeat(32);
      const feature = await server.inject({
        method: "POST", url: "/agent/v1/delivery-preview/static",
        headers: { authorization: "Bearer attempt-token" },
        payload: { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: "task" },
      });
      assert.equal(feature.statusCode, 202, feature.body);
      assert.deepEqual(previews.at(-1).task, { workItemId: "work-item:1", attemptId: "attempt:1",
        featureBuild: { sharedCheckout: featureCheckout, revision: "a".repeat(64) } });
    }
    const taskNodePreview = await server.inject({
      method: "POST", url: "/agent/v1/delivery-preview/node",
      headers: { authorization: "Bearer attempt-token" },
      payload: { descriptor: { kind: "nodeWeb", packageRoot: "output", packageScript: "preview", initialRoute: "/", readinessPath: "/health",
        expectedStatusClass: 2 }, scope: "task" },
    });
    assert.equal(taskNodePreview.statusCode, 202, taskNodePreview.body);
    assert.deepEqual(previews.at(-1).task, { workItemId: "work-item:1", attemptId: "attempt:1" });
    featureCheckout = undefined;
    for (const payload of [
      { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: "task",
        featureBuild: { sharedCheckout: "feature-" + "d".repeat(32), revision: "a".repeat(64) } },
      { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: "workItem" },
      { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: { attemptId: "attempt:other" } },
      { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint: "index.html" }, scope: "task", attemptId: "attempt:other" },
    ]) {
      const refused = await server.inject({ method: "POST", url: "/agent/v1/delivery-preview/static",
        headers: { authorization: "Bearer attempt-token" }, payload });
      assert.equal(refused.statusCode, 400, JSON.stringify(payload));
    }
    observedPreviewScopes.length = 0;
    previewProjection = {
      state: "ready", sessionGeneration: 4,
      descriptor: { kind: "staticWeb", entryPoint: "index.html", outputRevision: "b".repeat(64) },
      url: "http://127.0.0.1:49153/orchestra-preview/task/", files: ["index.html"], logs: [],
    };
    const inspectedTask = await server.inject({ method: "GET", url: "/agent/v1/delivery-preview?scope=task",
      headers: { authorization: "Bearer attempt-token" } });
    assert.equal(inspectedTask.statusCode, 200);
    assert.equal("url" in inspectedTask.json(), false);
    const taskTarget = await server.inject({ method: "GET", url: "/agent/v1/delivery-preview/target?sessionGeneration=4&scope=task",
      headers: { authorization: "Bearer attempt-token" } });
    assert.equal(taskTarget.statusCode, 200);
    assert.deepEqual([taskTarget.json().scope, taskTarget.json().sessionGeneration, taskTarget.json().targetUrl],
      ["task", 4, "http://127.0.0.1:49153/orchestra-preview/task/"]);
    assert.deepEqual(observedPreviewScopes, [{ workItemId: "work-item:1", attemptId: "attempt:1" }, { workItemId: "work-item:1", attemptId: "attempt:1" }]);
    for (const url of ["/agent/v1/delivery-preview?scope=all", "/agent/v1/delivery-preview?attemptId=attempt:other",
      "/agent/v1/delivery-preview/target?sessionGeneration=4&scope=everyone"]) {
      const refused = await server.inject({ method: "GET", url, headers: { authorization: "Bearer attempt-token" } });
      assert.equal(refused.statusCode, 400, url);
    }

    const namedReport = await server.inject({
      method: "POST",
      url: "/agent/v1/delivery-preview/static",
      headers: { authorization: "Bearer attempt-token" },
      payload: { descriptor: {
        kind: "staticWeb", outputRoot: "output", entryPoint: "market-outlook-2026.html",
      } },
    });
    assert.equal(namedReport.statusCode, 202);
    assert.deepEqual(previews.at(-1), {
      projectId: "project:bound",
      sourceRoot: "/managed/output/revisions/" + "a".repeat(64),
      descriptor: { kind: "staticWeb", outputRoot: ".", entryPoint: "market-outlook-2026.html" },
    });
    for (const entryPoint of [
      "../report.html", "nested/report.html", "C:\\report.html", "/report.html",
      "https://example.com/report.html", ".hidden.html", "script.js",
      "report.html?x", "report.html#x", "report.html\0", `${"a".repeat(256)}.html`,
      "\u212a-report.html", "\u017f-report.html", null,
    ]) {
      const invalidEntry = await server.inject({
        method: "POST", url: "/agent/v1/delivery-preview/static",
        headers: { authorization: "Bearer attempt-token" },
        payload: { descriptor: { kind: "staticWeb", outputRoot: "output", entryPoint } },
      });
      assert.equal(invalidEntry.statusCode, 400);
    }

    const human = await server.inject({
      method: "GET",
      url: "/agent/v1/task",
      headers: { "x-orchestra-session": "human-session" },
    });
    assert.equal(human.statusCode, 404);

    const inventedAuthority = await server.inject({
      method: "POST",
      url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        kind: "submission",
        summary: "Done",
        idempotencyKey: "submit-1",
        artifactRefs: [],
        checkRefs: [],
        lifecycle: "CLOSED",
      },
    });
    assert.equal(inventedAuthority.statusCode, 400);
    assert.equal(
      inventedAuthority.json().code,
      "AGENT_BRIDGE_UPDATE_ENVELOPE_INVALID",
    );

    const invalidCheckRef = await server.inject({
      method: "POST",
      url: "/agent/v1/updates",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        kind: "submission",
        summary: "Done",
        idempotencyKey: "submit-invalid-check-ref",
        artifactRefs: [],
        checkRefs: ["npm test passed"],
      },
    });
    assert.equal(invalidCheckRef.statusCode, 400);
    assert.equal(
      invalidCheckRef.json().code,
      "AGENT_BRIDGE_UPDATE_CHECK_REFS_INVALID",
    );
    await server.close();
  });

  await assertContractCase("ADR-115/FR-MEM-006: checkpoint route derives authority and accepts only observed references", async () => {
    const writes = [];
    let latestCheckpoint = null;
    let taskBindingStale = false;
    let authorityRace = false;
    let authorityRaceValidations = 0;
    let workspaceRace = false;
    let workspaceRaceSnapshots = 0;
    const selections = [];
    const availableFiles = new Set(["src/main.ts", "src/style.css", "assets/icon.png", "checks/receipt.json",
      "src/index.html", "assets/banner.png", "src/config.json", "src/test.ts", "src/setup.ts", "src/util.ts"]);
    let submissionRace = false;
    let submissionRaceProjects = 0;
    const packet = {
      task: {
        workItemId: "task:1",
        scope: {
          tenantId: "tenant:local",
          projectId: "project:bound",
          journeyId: "journey:1",
        },
        inputAttachments: [{
          attachmentId: "attachment:dataset",
          versionId: "attachment-version:1",
          safeName: "dataset.csv",
          detectedMediaType: "text/csv",
          byteLength: 128,
          contentDigest: `sha256:${"9".repeat(64)}`,
          relativePath: "inputs/dataset.csv",
        }],
      },
      agentId: "agent:1",
      attemptId: "attempt:1",
      executorId: "executor:1",
      runtimeKind: "codex-cli",
      configuredModel: "gpt-5.6-terra",
    };
    const server = await buildHttpServer({
      authenticator: {

        /** Authenticates the bearer token into its bounded bridge subject. */ async authenticate(request) {
          return request.authorizationHeader === "Bearer attempt-token"
            ? {
                status: "authenticated",
                subject: {
                  tenantId: "tenant:local",
                  subjectId: "agent-attempt:1",
                  method: "agentAttempt",
                },
              }
            : { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request-1" },
      correlationIds: { nextId: () => "correlation-1" },

      /** Registers the fixture tool routes on the isolated bridge server. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(
          instance,
          {
            task: () => packet,
            executionTask: () => packet,
            workingSetSession: () => ({
              packet,
              workspaceRoot: "C:\\project\\attempt-1",
              continuity: {
                attemptVersion: 1,
                assignmentGeneration: 5,
                leaseId: "lease:1",
                leaseGeneration: 5,
                fence: 5,
              },
              contextReceipt: {
                receiptId: "receipt:1",
                receiptHash: "a".repeat(64),
              },
            }),

            /** Records the typed consultant update posted through the bridge. */ async update() {},
          },
          undefined,
          {

            /** Validates the Task or submission against its current fence. */ async validate() {
              if (taskBindingStale) {
                throw new Error("CONSULTANT_TASK_BINDING_STALE");
              }
              const version = authorityRace &&
                  ++authorityRaceValidations > 1
                ? 7
                : 6;
              return {
                id: "task:1",
                tenantId: "tenant:local",
                projectId: "project:bound",
                workspaceId: "workspace:1",
                version,
                classification: ["internal"],
                executionContract: {
                  stopCondition: "Stop after the self-checks pass.",
                },
              };
            },

            /** Returns the project snapshot available to this bridge fixture. */ async project() {
              const currentSubmission = submissionRace &&
                  ++submissionRaceProjects > 1
                ? {
                    id: "submission:2",
                    summary: "Replacement candidate",
                    artifactRefs: ["artifact:project-output-revision:new"],
                    checkRefs: [],
                    evidenceRefs: [],
                    risks: [],
                    submittedAt: "2026-08-29T12:15:00.000Z",
                  }
                : {
                    id: "submission:1",
                    summary: "Current candidate",
                    artifactRefs: ["artifact:project-output-revision:old"],
                    checkRefs: ["acceptance"],
                    evidenceRefs: ["evidence:1"],
                    risks: [],
                    submittedAt: "2026-08-29T12:00:00.000Z",
                  };
              return {
                asOfPosition: "12",
                truncated: false,
                items: [
                  {
                    id: "task:1",
                    version: 6,
                    level: "task",
                    parentId: null,
                    iterationId: null,
                    hierarchyStatus: "linked",
                    reconciliationRequired: true,
                    checks: [{ key: "acceptance", version: 2 }],
                    evidence: [{ id: "evidence:1", checkKey: "acceptance", checkVersion: 2 }],
                    submissions: [currentSubmission],
                  },
                ],
              };
            },

            /** Submits the validated result through the owning service boundary. */ async submit() {},
          },
          undefined,
          {

            /** Persists the Task working-set checkpoint posted by the attempt. */ async checkpoint(command, authority) {
              writes.push(structuredClone({ command, authority }));
              latestCheckpoint = {
                checkpointId: "checkpoint:1",
                sequence: 1,
                checkpointManifestSha256: `sha256:${"c".repeat(64)}`,
                createdAtUnixMs: 120_000,
                retentionExpiresAtUnixMs: 123_456,
                payload: structuredClone(command.payload),
              };
              return {
                recovered: false,
                checkpoint: latestCheckpoint,
              };
            },

            /** Returns the latest retained working-set checkpoint. */ async latest() { return structuredClone(latestCheckpoint); },
          },
          {

            /** Like the production adapter, only return revisions for files named by the route. */
            async snapshot(root, _packet, paths = []) {
              assert.equal(root, "C:\\project\\attempt-1");
              selections.push([...paths]);
              const digest = workspaceRace && ++workspaceRaceSnapshots > 1
                ? `sha256:${"e".repeat(64)}`
                : `sha256:${"b".repeat(64)}`;
              return {
                digest,
                files: paths.filter(path => availableFiles.has(path)).map(relativePath => ({
                  relativePath,
                  digest: `sha256:${"f".repeat(64)}`,
                })),
              };
            },
            digest: () => "d".repeat(64),
          },
        );
      },
    });
    const workspaceRef = {
      referenceKind: "workspaceSnapshot",
      referenceId: "workspace:task:1",
    };
    const artifactRef = {
      referenceKind: "artifact",
      referenceId: "artifact:project-output-revision:old",
    };
    const sideEffectRef = {
      referenceKind: "sideEffectReconciliation",
      referenceId: "task:1",
    };
    const fileRef = {
      referenceKind: "file",
      referenceId: "src/main.ts",
    };
    const attachmentRef = {
      referenceKind: "inputAttachment",
      referenceId: "attachment:dataset",
    };
    const semanticPayload = {
      workUnits: [{
        workUnitId: "unit-1",
        workKind: "implementation",
        label: "Continue the exact Task",
        status: "active",
        subject: workspaceRef,
        evidence: [artifactRef, fileRef, attachmentRef],
      }],
      observations: [],
      verifications: [],
      unresolvedItems: [{
        unresolvedItemId: "unknown-side-effect-1",
        kind: "unknownSideEffect",
        summary: "Reconcile the external operation before repeating it.",
        subjects: [sideEffectRef],
        evidence: [],
      }],
      changedResources: [],
      nextAction: "Run the remaining self-check.",
    };
    const response = await server.inject({
      method: "POST",
      url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "checkpoint-1",
        expectedSequence: 1,
        predecessorCheckpointId: null,
        payload: semanticPayload,
      },
    });

    assert.equal(response.statusCode, 201, response.body);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].authority.taskVersion, 6);
    assert.equal(writes[0].authority.featureVersion, 6, "ADR-270: a flat Task is its own checkpoint scope");
    assert.equal(writes[0].authority.fence, 5);
    assert.equal(writes[0].authority.contextReceiptId, "receipt:1");
    assert.deepEqual(writes[0].command.payload.workUnits[0].subject, {
      ...workspaceRef,
      revision: `sha256:${"b".repeat(64)}`,
      projectId: "project:bound",
      taskId: "task:1",
    });
    assert.deepEqual(writes[0].command.payload.workUnits[0].evidence, [
      {
        ...artifactRef,
        revision: "submission:submission:1",
        projectId: "project:bound",
        taskId: "task:1",
      },
      {
        ...fileRef,
        revision: `sha256:${"f".repeat(64)}`,
        projectId: "project:bound",
        taskId: "task:1",
      },
      {
        ...attachmentRef,
        revision:
          `version:attachment-version:1:content:sha256:${"9".repeat(64)}`,
        projectId: "project:bound",
        taskId: "task:1",
      },
    ]);
    assert.deepEqual(
      writes[0].command.payload.unresolvedItems[0].subjects,
      [{
        ...sideEffectRef,
        revision: "required:true",
        projectId: "project:bound",
        taskId: "task:1",
      }],
    );
    assert.equal(
      writes[0].command.payload.stopConditionRef,
      `stop-condition:sha256:${"d".repeat(64)}`,
    );
    assert.equal(
      writes[0].command.payload.compactionCoverage.coveredSourceHash,
      `sha256:${"a".repeat(64)}`,
    );

    const current = await server.inject({
      method: "GET",
      url: "/agent/v1/task/working-set",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(current.statusCode, 200, current.body);
    assert.equal(current.json().taskId, "task:1");
    assert.match(current.json().appendAuthorityHash, /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(current.json().checkpoint, {
      checkpointId: "checkpoint:1",
      sequence: 1,
      checkpointManifestSha256: `sha256:${"c".repeat(64)}`,
      createdAtUnixMs: 120_000,
      retainedUntilUnixMs: 123_456,
      semanticPayloadSha256: `sha256:${createHash("sha256")
        .update(canonicalize(semanticPayload), "utf8")
        .digest("hex")}`,
    });
    taskBindingStale = true;
    const terminated = await server.inject({
      method: "GET",
      url: "/agent/v1/task/working-set",
      headers: { authorization: "Bearer attempt-token" },
    });
    assert.equal(terminated.statusCode, 409, terminated.body);
    assert.equal(terminated.json().code, "CONSULTANT_TASK_BINDING_STALE");
    taskBindingStale = false;

    const unauthorized = await server.inject({
      method: "POST",
      url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "checkpoint-2",
        expectedSequence: 1,
        predecessorCheckpointId: null,
        payload: {
          workUnits: [{
            workUnitId: "unit-1",
            workKind: "implementation",
            label: "Continue the exact Task",
            status: "active",
            subject: { ...workspaceRef, referenceId: "workspace:other-task" },
            evidence: [],
          }],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "Run the remaining self-check.",
        },
      },
    });
    assert.equal(unauthorized.statusCode, 403, unauthorized.body);

    authorityRace = true;
    authorityRaceValidations = 0;
    const raced = await server.inject({
      method: "POST",
      url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "checkpoint-raced-authority",
        expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:1",
        payload: {
          workUnits: [{
            workUnitId: "unit-1",
            workKind: "implementation",
            label: "Continue the exact Task",
            status: "active",
            subject: workspaceRef,
            evidence: [],
          }],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "Run the remaining self-check.",
        },
      },
    });
    assert.equal(raced.statusCode, 409, raced.body);
    assert.equal(raced.json().code, "TASK_WORKING_SET_AUTHORITY_CHANGED");
    assert.equal(writes.length, 1, "the raced sequence must remain unconsumed");

    authorityRace = false;
    workspaceRace = true;
    workspaceRaceSnapshots = 0;
    const workspaceRaced = await server.inject({
      method: "POST",
      url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "checkpoint-raced-workspace",
        expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:1",
        payload: {
          workUnits: [{
            workUnitId: "unit-1",
            workKind: "implementation",
            label: "Continue the exact Task",
            status: "active",
            subject: workspaceRef,
            evidence: [],
          }],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "Run the remaining self-check.",
        },
      },
    });
    assert.equal(workspaceRaced.statusCode, 409, workspaceRaced.body);
    assert.equal(
      workspaceRaced.json().code,
      "TASK_WORKING_SET_AUTHORITY_CHANGED",
    );
    assert.equal(writes.length, 1, "workspace drift must not consume the sequence");

    workspaceRace = false;
    submissionRace = true;
    submissionRaceProjects = 0;
    const submissionRaced = await server.inject({
      method: "POST",
      url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" },
      payload: {
        idempotencyKey: "checkpoint-raced-submission",
        expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:1",
        payload: {
          workUnits: [{
            workUnitId: "unit-1",
            workKind: "implementation",
            label: "Continue from the current submitted artifact",
            status: "active",
            subject: workspaceRef,
            evidence: [artifactRef],
          }],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "Run the remaining self-check.",
        },
      },
    });
    assert.equal(submissionRaced.statusCode, 409, submissionRaced.body);
    assert.equal(
      submissionRaced.json().code,
      "TASK_WORKING_SET_AUTHORITY_CHANGED",
    );
    assert.equal(writes.length, 1, "submission drift must not consume the sequence");
    submissionRace = false;
    const simplePayload = { summary: "Counter implementation is ready.", files: ["src/main.ts"],
      checks: [{ name: "browser-counter-interactions", outcome: "passed", details: "Increase and reset passed." }],
      observations: [], verifications: [], unresolvedItems: [], changedResources: [], nextAction: "Finish the Task." };
    const checkpoint = payload => server.inject({ method: "POST", url: "/agent/v1/task/working-set/checkpoints",
      headers: { authorization: "Bearer attempt-token" }, payload: {
        idempotencyKey: "checkpoint-simple", expectedSequence: 2, predecessorCheckpointId: "checkpoint:1", payload } });
    const simple = await checkpoint(simplePayload);
    assert.equal(simple.statusCode, 201, simple.body);
    assert.equal(writes[1].command.payload.workReport.checks[0].name, "browser-counter-interactions");
    assert.equal(writes[1].command.payload.workReport.source, "taskOwner");
    assert.equal(writes[1].command.payload.verifications[0].receipt, null);
    assert.deepEqual(writes[1].command.payload.changedResources, [], "supporting files are not presumed changed");
    assert.equal(writes[1].command.payload.workUnits[0].subject.referenceId, "workspace:task:1");
    const unknownCheck = { referenceKind: "check", referenceId: "browser-counter-interactions" };
    const optional = await checkpoint({ ...simplePayload, observations: [{ observationId: "note:1", standing: "observation",
      summary: "The controls responded.", subjects: [workspaceRef], evidence: [unknownCheck] }],
      verifications: [{ verificationId: "verification:1", checkKind: "browser", outcome: "passed", receipt: unknownCheck, limitations: [] }] });
    assert.equal(optional.statusCode, 201, optional.body);
    assert.deepEqual(optional.json().warnings, ["observations[0].evidence[0]", "verifications[0].receipt"]);
    const saved = writes[2].command.payload;
    assert.equal(saved.observations[0].summary, "The controls responded.");
    assert.deepEqual(saved.observations[0].evidence, []);
    assert.equal(saved.unresolvedItems.length, 2);
    assert.match(saved.unresolvedItems[0].summary, /browser-counter-interactions/u);
    const requiredUnknown = await checkpoint({ ...simplePayload, workUnits: [{ workUnitId: "work:1", workKind: "implementation",
      label: "Required subject", status: "active", subject: unknownCheck, evidence: [] }] });
    assert.equal(requiredUnknown.statusCode, 403, requiredUnknown.body);
    const malformed = await checkpoint({ ...simplePayload, observations: "invalid container" });
    assert.equal(malformed.statusCode, 400, malformed.body);
    const nullReference = await checkpoint({ ...simplePayload, observations: [{ observationId: "note:1", standing: "observation",
      summary: "Malformed support remains invalid.", subjects: [workspaceRef], evidence: [null] }] });
    assert.equal(nullReference.statusCode, 400, nullReference.body);
    assert.equal(writes.length, 3, "required authorization and shape failures append nothing");
    const missingSupport = await checkpoint({ ...simplePayload, files: ["src/main.ts", ".orchestra/TASK.json"],
      checks: [{ name: "partial-check", outcome: "inconclusive", details: "A supporting file is not available yet.", files: ["planned.txt"] },
        { name: "missing-rule", outcome: "passed", details: "Reported before a file disappeared.", kind: "fileInputs", files: ["src/main.ts", "planned.txt"] }] });
    assert.equal(missingSupport.statusCode, 201, missingSupport.body);
    assert.deepEqual(missingSupport.json().warnings, ["files[1]", "files[2]"]);
    const partial = writes.at(-1).command.payload;
    assert.deepEqual(partial.workReport.files.map(file => file.path), ["src/main.ts"]);
    assert.equal(partial.workReport.checks[0].outcome, "inconclusive");
    assert.deepEqual(partial.workReport.checks[0].files, []);
    assert.equal(partial.workReport.checks[1].kind, undefined, "incomplete file inputs never retain file-only standing");
    assert.match(partial.verifications[0].limitations.join(" "), /could not be bound/);
    assert.equal(partial.unresolvedItems.length, 2);
    assert.match(partial.unresolvedItems[0].summary, /\.orchestra\/TASK.json/);
    assert.match(partial.unresolvedItems[1].summary, /planned.txt/);
    const badPath = await checkpoint({ ...simplePayload, files: ["../outside.txt"] });
    assert.equal(badPath.statusCode, 400, badPath.body);
    assert.equal(writes.length, 4, "checkpoint normalization cannot admit files outside the workspace");

    // Each structured reference position can independently select a file. The same
    // normalized selection must be checked again before the checkpoint is appended.
    const file = referenceId => ({ referenceKind: "file", referenceId });
    const changed = path => ({ disposition: "changed", resource: file(path) });
    const structured = await checkpoint({
      ...semanticPayload,
      files: ["src/main.ts"],
      checks: [{ ...simplePayload.checks[0], files: ["src/style.css"] }],
      workUnits: [{ ...semanticPayload.workUnits[0], subject: file("assets\\icon.png"), evidence: [file("src/index.html")] }],
      observations: [{ observationId: "note:2", standing: "observation", summary: "Styles checked.",
        subjects: [file("src/config.json")], evidence: [file("src/test.ts")] }],
      verifications: [{ verificationId: "verification:2", checkKind: "browser", outcome: "passed",
        receipt: file("checks/receipt.json"), limitations: [] }],
      unresolvedItems: [{ ...semanticPayload.unresolvedItems[0], subjects: [file("src/setup.ts")], evidence: [file("src/util.ts")] }],
      changedResources: [changed("assets/banner.png"), changed("src/main.ts")],
    });
    assert.equal(structured.statusCode, 201, structured.body);
    for (const paths of selections.slice(-2)) assert.deepEqual([...paths].sort(), [...availableFiles].sort());
    const bound = writes.at(-1).command.payload;
    assert.equal(bound.workUnits[0].subject.referenceId, "assets/icon.png");
    assert.deepEqual(bound.workReport.files.map(item => item.path), ["src/main.ts", "src/style.css"]);
    assert.equal(bound.changedResources[0].resource.revision, `sha256:${"f".repeat(64)}`);

    const absent = await checkpoint({ ...simplePayload, changedResources: [changed("assets/missing.png")] });
    assert.equal(absent.statusCode, 403, absent.body);
    assert.equal(absent.json().code, "TASK_WORKING_SET_REFERENCE_UNAUTHORIZED");
    assert.equal(absent.headers["x-orchestra-checkpoint-field"], "changedResources[0].resource");
    assert.deepEqual(selections.at(-1), ["src/main.ts", "assets/missing.png"]);
    const beforeInvalid = selections.length;
    for (const path of ["../outside.txt", "C:\\outside.txt", "/outside.txt", "assets/icon.png:stream"]) {
      const unsafe = await checkpoint({ ...simplePayload, changedResources: [changed(path)] });
      assert.equal(unsafe.statusCode, 400, unsafe.body);
      assert.equal(unsafe.json().code, "TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
    }
    const tooMany = await checkpoint({ ...simplePayload,
      changedResources: Array.from({ length: 64 }, (_, i) => changed(`assets/${i}.png`)) });
    assert.equal(tooMany.statusCode, 400, tooMany.body);
    assert.equal(tooMany.json().code, "TASK_REPORT_FILES_LIMIT_EXCEEDED");
    assert.equal(selections.length, beforeInvalid, "reject invalid or excessive paths before capture");
    assert.equal(writes.length, 5, "a missing or invalid reference cannot authorize a checkpoint");
    await server.close();
  });

  await assertContractCase("ADR-266/FR-TOOL-001/NFR-SEC-001: Task sections and linked work are attempt-bound bounded reads", async () => {
    const item = (id, overrides = {}) => ({ id, key: id, version: 1, level: "task", title: id, description: `Body ${id}`,
      workKind: "implementation", state: "IN_PROGRESS", waitKind: "NONE", waitReason: null, assignedTo: null,
      parentId: null, iterationId: null, dependencyWorkItemIds: [], progress: {}, executionContract: null,
      checks: [], evidence: [], submissions: [], latestResolution: null, ...overrides });
    const packet = { agentId: "agent:1", attemptId: "attempt:1", executorId: "executor:1",
      resolved: { objective: "Exact objective.", requirements: [], acceptanceCriteria: [], decisionsAndSources: [] },
      task: { workItemId: "task:1", workItemKey: "TASK-1", workItemVersion: 2, lifecycle: "IN_PROGRESS",
        scope: { projectId: "project:1", planVersionId: "plan-version:1", workKind: "implementation" },
        dependencyWorkItemIds: [], executionContract: { action: "work" } } };
    const jira = { asOfPosition: "3", truncated: false, items: [item("task:1", { dependencyWorkItemIds: ["task:dep"] }),
      item("task:dep"), item("task:other")] };
    let projectReads = 0;
    const server = await buildHttpServer({
      authenticator: {
        /** Authenticates only the attempt bearer and a human session. */ async authenticate(request) {
          if (request.authorizationHeader === "Bearer attempt-token") return { status: "authenticated", subject: { tenantId: "tenant:local", subjectId: "attempt:subject", method: "agentAttempt" } };
          if (request.localSessionHeader === "human-session") return { status: "authenticated", subject: { tenantId: "tenant:local", subjectId: "human:1", method: "localSession" } };
          return { status: "denied" };
        },
      },
      requestIds: { nextId: () => "request:1" }, correlationIds: { nextId: () => "correlation:1" },
      /** Registers the bridge with one attempt packet and a live Jira projection. */ registerRoutes(instance) {
        registerAgentBridgeRoutes(instance, {
          task: (subjectId) => subjectId === "attempt:subject" ? packet : null,
          executionTask: () => packet,
          update: async () => { throw new Error("unused"); },
        }, undefined, { project: async () => { projectReads++; return jira; } });
      },
    });
    const get = (url, headers = { authorization: "Bearer attempt-token" }) => server.inject({ method: "GET", url, headers });
    const index = await get("/agent/v1/task/context");
    assert.equal(index.statusCode, 200, index.body);
    assert.equal(index.json().schemaVersion, "orchestra.task-context-index.v1");
    assert.equal(index.json().task.workItemId, "task:1");
    const objective = await get("/agent/v1/task/context?section=objective&part=0");
    assert.deepEqual(objective.json().value, packet.resolved);
    for (const url of ["/agent/v1/task/context?section=bogus", "/agent/v1/task/context?section=objective&part=x",
      "/agent/v1/task/context?section=objective&part=3"]) {
      const refused = await get(url);
      assert.equal(refused.statusCode, 400, url);
      assert.match(refused.json().code, /^TASK_CONTEXT_(SECTION|PART)_INVALID$/u);
    }
    const related = await get("/agent/v1/task/related");
    assert.equal(related.statusCode, 200, related.body);
    assert.deepEqual(related.json().items.map(({ id }) => id), ["task:1", "task:dep"]);
    const detail = await get("/agent/v1/task/related?workItemId=task%3Adep");
    assert.equal(detail.json().description, "Body task:dep");
    const unlinked = await get("/agent/v1/task/related?workItemId=task%3Aother");
    assert.equal(unlinked.statusCode, 403);
    assert.equal(unlinked.json().code, "RELATED_WORK_NOT_LINKED");
    assert.equal(projectReads, 3, "each related read uses the live projection");
    for (const url of ["/agent/v1/task/context", "/agent/v1/task/related"]) {
      assert.notEqual((await get(url, {})).statusCode, 200, `${url} requires attempt credentials`);
      assert.notEqual((await get(url, { "x-orchestra-session": "human-session" })).statusCode, 200, `${url} refuses human sessions`);
    }
    await server.close();
  });
}

/** The HTTP route maps asynchronous sink refusals through its existing typed error boundary. */
export async function verifyAsyncUpdateFailureContract() {
  const server = await buildHttpServer({
    authenticator: { authenticate: async () => ({ status: "authenticated", subject: {
      tenantId: "tenant:local", subjectId: "attempt:1", method: "agentAttempt" } }) },
    requestIds: { nextId: () => "request:async-update" }, correlationIds: { nextId: () => "correlation:async-update" },
    registerRoutes(instance) {
      registerAgentBridgeRoutes(instance, { task: () => null, executionTask: () => null,
        async update() { await Promise.resolve(); throw new Error("CONSULTANT_TASK_BINDING_STALE"); } });
    },
  });
  try {
    for (const kind of ["question", "blocked", "progress"]) {
      const response = await server.inject({ method: "POST", url: "/agent/v1/updates", payload: {
        kind, summary: "Obsolete attempt must not write.", idempotencyKey: `stale:${kind}`, artifactRefs: [], checkRefs: [] } });
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().code, "CONSULTANT_TASK_BINDING_STALE");
    }
  } finally { await server.close(); }
}

/** Bind local findings retrieval to the project source while preserving exact Task/review/remote scopes. */
export async function verifyReadInPlaceSourceContract() {
  /** Build the authenticated route around one live Task and a caller-supplied corpus adapter. */
  async function fixture(corpus, workspaceRoot = "C:\\plain-task") {
    const state = { id: "task:source", version: 4, lifecycle: "IN_PROGRESS", tenantId: "tenant:local",
      projectId: "project:source", classification: ["internal"],
      executionContract: { action: "work", artifactPolicy: "evidenceOnly" } };
    const inputAttachment = { attachmentId: "attachment:source", versionId: "attachment:source:v1", safeName: "brief.txt",
      detectedMediaType: "text/plain", byteLength: 5, contentDigest: `sha256:${"a".repeat(64)}` };
    const packet = { agentId: "agent:source", attemptId: "attempt:source", executorId: "executor:source", task: {
      workItemId: state.id, workItemVersion: 4, scope: { tenantId: state.tenantId, projectId: state.projectId,
        journeyId: "journey:source" }, inputAttachments: [inputAttachment] } };
    const session = { packet, workspaceRoot, contextReceipt: { receiptId: "context:source", receiptHash: `sha256:${"b".repeat(64)}` } };
    const server = await buildHttpServer({ authenticator: { authenticate: async () => ({ status: "authenticated",
      subject: { tenantId: state.tenantId, subjectId: "subject:source", method: "agentAttempt" } }) },
      requestIds: { nextId: () => "request:source" }, correlationIds: { nextId: () => "correlation:source" },
      registerRoutes(instance) { registerAgentBridgeRoutes(instance, { task: () => packet, executionTask: () => packet,
        workingSetSession: () => session, contextSession: () => session, update: async () => assert.fail("retrieval cannot update a Task") },
      undefined, { validate: async () => structuredClone(state), project: async () => assert.fail("retrieval cannot edit project state"),
        submit: async () => assert.fail("retrieval cannot submit a Task") }, undefined, undefined, undefined, corpus); } });
    return { state, server, inputAttachment, workspaceRoot, packet,
      search: () => server.inject({ method: "POST", url: "/agent/v1/corpus/search", payload: { idempotencyKey: "source-search",
        text: "source", sourceKinds: ["repository"], resultLimit: 5, maxTokens: 100 } }),
      reference: payload => server.inject({ method: "POST", url: "/agent/v1/corpus/repository-reference", payload }) };
  }

  await assertContractCase("FR-TOOL-001: engineering guides are bounded, offline and available only to a live Task", async () => {
    const f = await fixture(undefined);
    const read = payload => f.server.inject({ method: "POST", url: "/agent/v1/engineering/skill", payload });
    try {
      const catalog = await read({});
      assert.equal(catalog.statusCode, 200, catalog.body);
      assert.ok(catalog.body.length < 1_500, "discovery stays compact");
      const topics = {
        "code-design": /invariant/u, review: /diff/u, documentation: /example/u, architecture: /rollback/u,
        observability: /correlation ID.*monotonic clock.*credentials.*recovery/su, testing: /fails.*passes/su,
        security: /authorization/u, performance: /baseline/u, formatting: /changed files/u,
        "typescript-javascript": /tsconfig/u, python: /pytest/u, rust: /cargo clippy/u,
        go: /go vet/u, java: /Gradle check/u, csharp: /dotnet test/u,
        "game-3d": /authoring requirements.*Blender.*Three\.js.*orchestraReview.*gameplay distance.*frame time.*browser check/su,
        "3d-organic-modeling": /reference images.*ratios.*cross sections.*limb roots.*gaps/su,
        "3d-hard-surface": /dimensions.*negative spaces.*bevels.*pivots.*after export/su,
        "3d-environment": /camera height.*landmark.*clusters.*closest reachable camera/su,
        "3d-materials": /roughness.*UVs.*sRGB.*authorized textures.*exported model/su,
        "3d-lighting": /key light.*contact shadows.*reference.*contrast.*target engine/su,
        "3d-animation": /skeleton.*weights.*shape keys.*loop.*exported clip/su,
        "3d-game-integration": /engine.*approved revisions.*actual game.*collision.*orchestraReview.*cold load/su,
        "3d-performance": /frame time.*draw calls.*memory.*levels of detail.*same path.*tradeoffs/su,
        "3d-visual-review": /reference.*unverified.*mismatch.*Change the model.*same views.*One shot.*automatically.*Guided.*explicit stops/su,
      };
      assert.deepEqual(catalog.json().skills.map(({ id }) => id), Object.keys(topics));
      for (const entry of catalog.json().skills) {
        assert.deepEqual(Object.keys(entry).sort(), ["description", "id"]);
        assert.ok(entry.description);
        const selected = await read({ skill: entry.id });
        assert.equal(selected.statusCode, 200, selected.body);
        const { instructions } = selected.json();
        assert.deepEqual(selected.json(), { id: entry.id, instructions: engineeringSkillInstructions(entry.id) });
        assert.ok(instructions.length < 1_200, entry.id);
        assert.match(instructions, topics[entry.id]);
        if (entry.id === "game-3d") {
          assert.match(instructions, /organic forms.*props.*recheck the same views.*unverified/u);
          assert.match(instructions, /approved.*private One shot.*actual game before scaling up/su);
          assert.doesNotMatch(instructions, /scene_create|scene_preview|partEdits|review\.png/u);
        }
        assert.match(instructions, /project preferences.*no permission to install/u);
      }
      for (const payload of [{ skill: "constructor" }, { skill: "__proto__" }, { skill: "../secret" }, { skill: null },
        { skill: 42 }, { projectId: "other" }, { skill: "go", url: "external" }]) {
        const denied = await read(payload);
        assert.deepEqual([denied.statusCode, denied.json().code], [400, "ENGINEERING_SKILL_INVALID"]);
      }
      f.state.lifecycle = "CLOSED";
      for (const payload of [{}, { skill: "python" }]) assert.equal((await read(payload)).statusCode, 409);
    } finally { await f.server.close(); }
  });

  await assertContractCase("UI-175/FR-TOOL-001: ordinary Tasks discover and read built-in UX guidance without a saved design or renderer", async () => {
    const f = await fixture(undefined);
    const read = payload => f.server.inject({ method: "POST", url: "/agent/v1/designs/skill", payload });
    try {
      const catalog = await read({});
      assert.equal(catalog.statusCode, 200, catalog.body);
      assert.deepEqual(catalog.json().skills.map(({ id }) => id), ["interface-design", "frontend-design", "impeccable"]);
      for (const entry of catalog.json().skills) {
        assert.deepEqual(Object.keys(entry).sort(), ["description", "id"]);
        assert.ok(entry.description);
        const selected = await read({ skill: entry.id });
        assert.deepEqual([selected.statusCode, selected.json()], [200, { id: entry.id, instructions: taskDesignSkillInstructions(entry.id) }]);
      }
      for (const payload of [{ skill: "unregistered" }, { skill: "../secret" }, { skill: null }, { projectId: "other" }]) {
        assert.equal((await read(payload)).statusCode, 400);
      }
      f.state.lifecycle = "CLOSED";
      assert.equal((await read({})).statusCode, 409);
    } finally { await f.server.close(); }
  });

  await assertContractCase("P10SOURCELOOKUP-01/ADR-283/FR-MEM-009: only local no-Git findings work reads the project and keeps assigned attachment scope", async () => {
    const observed = [];
    const f = await fixture({ search: async (_command, authority) => { observed.push(authority); return { results: [] }; } });
    try {
      for (const [label, contract, expected] of [
        ["local findings", { action: "work", artifactPolicy: "evidenceOnly" }, "project"],
        ["writer", { action: "work", artifactPolicy: "workspaceChanges" }, undefined],
        ["Git-backed evidence", { action: "work", artifactPolicy: "evidenceOnly", git: {} }, undefined],
        ["review", { action: "work", artifactPolicy: "evidenceOnly", reviewTask: {} }, undefined],
        ["deliberation", { action: "work", artifactPolicy: "evidenceOnly", deliberation: {} }, undefined],
        ["remote", { action: "work", artifactPolicy: "evidenceOnly", remoteExecution: {} }, undefined],
        ["preview", { action: "verifyPreview", artifactPolicy: "evidenceOnly" }, undefined],
        ["publication", { action: "publishPreview", artifactPolicy: "evidenceOnly" }, undefined],
        ["missing contract", undefined, undefined],
      ]) {
        f.state.executionContract = contract;
        const response = await f.search();
        assert.equal(response.statusCode, 200, `${label}: ${response.body}`);
        const authority = observed.at(-1);
        assert.equal(authority.repositoryScope, expected, label);
        assert.equal(authority.workspaceRoot, f.workspaceRoot, "attachment custody stays in this exact Task workspace");
        assert.deepEqual(authority.inputAttachments, [f.inputAttachment]);
        assert.equal(authority.workItemId, f.state.id);
        assert.equal(authority.attemptId, "attempt:source");
      }
      const before = observed.length;
      f.state.lifecycle = "CLOSED";
      const stale = await f.search();
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(stale.json().code, "PROJECT_CORPUS_AUTHORITY_CHANGED");
      assert.equal(observed.length, before, "a stale Task cannot reach project source");
    } finally { await f.server.close(); }
  });

  await assertContractCase("P10SOURCELOOKUP-01/FR-MEM-009/NFR-SEC-001: repository references accept omitted blob identity but reject malformed supplied Git coordinates", async () => {
    const observed = [];
    const f = await fixture({ verifyRepositoryReference: async (command, authority) => {
      observed.push({ command, authority }); return { accepted: true }; } });
    const payload = { idempotencyKey: "source-reference", revision: "a".repeat(40), relativePath: "src/client.ts", startLine: 1, endLine: 2 };
    try {
      const withoutBlob = await f.reference(payload);
      assert.equal(withoutBlob.statusCode, 200, withoutBlob.body);
      assert.equal(Object.hasOwn(observed[0].command.candidate, "blobHash"), false,
        "derivation belongs to the repository adapter rather than the caller or HTTP route");
      assert.equal(observed[0].authority.repositoryScope, "project");
      const supplied = { ...payload, revision: "c".repeat(64), blobHash: "d".repeat(64), symbol: "client" };
      assert.equal((await f.reference(supplied)).statusCode, 200);
      assert.deepEqual(observed.at(-1).command.candidate, { kind: "repository", revision: supplied.revision,
        blobHash: supplied.blobHash, relativePath: supplied.relativePath, startLine: 1, endLine: 2, symbol: "client" });
      const before = observed.length;
      for (const invalid of [
        ...[null, "", "HEAD", "a".repeat(41), "a".repeat(63)].map(blobHash => ({ ...payload, blobHash })),
        ...["HEAD", ":0", "a".repeat(41), "a".repeat(63)].map(revision => ({ ...payload, revision })),
        { ...payload, extra: true }, { ...payload, startLine: 0 },
      ]) {
        const response = await f.reference(invalid);
        assert.equal(response.statusCode, 400, JSON.stringify(invalid));
        assert.equal(response.json().code, "PROJECT_CORPUS_COMMAND_INVALID");
      }
      assert.equal(observed.length, before, "malformed selectors never reach source lookup");
    } finally { await f.server.close(); }
  });

  await assertContractCase("P10SOURCELOOKUP-01/FR-GIT-001/FR-MEM-009: a plain findings Task reads bound source and cites an exact unmerged commit without changing Git", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-findings-corpus-"));
    const repository = join(root, "repository"), workspace = join(root, "task");
    let f;
    try {
      await mkdir(repository); await mkdir(workspace);
      const git = args => { const result = spawnSync("git", hardenedGitArguments(["-C", repository, ...args]), {
        cwd: dirname(process.execPath), windowsHide: true, shell: false, encoding: "utf8",
        env: { ...hardenedGitEnvironment(process.env), GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@orchestra.invalid",
          GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@orchestra.invalid",
          GIT_AUTHOR_DATE: "2026-10-23T00:00:00Z", GIT_COMMITTER_DATE: "2026-10-23T00:00:00Z" } });
        assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
      git(["init", "--quiet", "--initial-branch=main"]);
      await writeFile(join(repository, "base.ts"), "export const source = 'bound main';\n");
      git(["add", "--", "base.ts"]); git(["commit", "--quiet", "-m", "base source"]);
      const main = git(["rev-parse", "HEAD"]);
      git(["checkout", "--quiet", "-b", "source"]);
      await mkdir(join(repository, "src"));
      const sourceBody = "export const client = 'exact unmerged source';\n";
      await writeFile(join(repository, "src", "client.ts"), sourceBody);
      git(["add", "--", "src/client.ts"]); git(["commit", "--quiet", "-m", "unmerged source"]);
      const revision = git(["rev-parse", "HEAD"]), blobHash = git(["rev-parse", "HEAD:src/client.ts"]);
      git(["checkout", "--quiet", "main"]);
      await writeFile(join(repository, "untracked.txt"), "preserve pending local work\n");
      const status = git(["status", "--porcelain"]);
      const source = new ProjectCorpusWorkspaceSource({ now: () => "2026-10-23T00:00:00Z",
        digest: value => createHash("sha256").update(value).digest("hex"), attachments: { readBytes: async () => undefined },
        projectRepository: async (projectId, pin) => {
          assert.equal(projectId, "project:source");
          return { root: repository, targetRef: pin?.commitSha ?? "refs/heads/main" };
        } });
      f = await fixture({ search: async (_command, authority) => ({ documents: await source.list(authority, ["repository"]) }),
        verifyRepositoryReference: async (command, authority) => await source.verifyRepositoryReference(authority, command.candidate) }, workspace);
      const search = await f.search();
      assert.equal(search.statusCode, 200, search.body);
      assert.match(search.json().documents[0].body, /bound main/u);
      const payload = { idempotencyKey: "exact-source", revision, relativePath: "src/client.ts", startLine: 1, endLine: 1 };
      const canonical = await f.reference(payload);
      assert.equal(canonical.statusCode, 200, canonical.body);
      assert.equal(canonical.json().body, sourceBody.trimEnd());
      assert.deepEqual(canonical.json().reference.locator, { kind: "repository", revision, blobHash,
        relativePath: "src/client.ts", startLine: 1, endLine: 1 });
      const compatible = await f.reference({ ...payload, blobHash });
      assert.equal(compatible.statusCode, 200, compatible.body);
      assert.deepEqual(compatible.json(), canonical.json(), "legacy full-blob selectors retain their canonical citation");
      f.packet.task.findingsSources = [{ workItemId: "prerequisite", candidateId: "candidate:source", commitSha: revision }];
      const pinned = await f.search();
      assert.equal(pinned.statusCode, 200, pinned.body);
      assert.deepEqual(pinned.json().documents.map(document => document.reference.sourceVersion), [revision, revision]);
      assert.ok(pinned.json().documents.some(document => document.body === sourceBody));
      assert.equal(git(["rev-parse", "HEAD"]), main, "a citation never integrates or switches the target");
      assert.equal(git(["status", "--porcelain"]), status);
    } finally { await f?.server.close(); await rm(root, { recursive: true, force: true }); }
  });
}
