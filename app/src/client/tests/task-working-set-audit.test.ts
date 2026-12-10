/** Checks minimized working-set audit projections, honest absence, and rejection of semantic content in audit responses. */

import { it, expect, vi } from "vitest";
import { TaskWorkingSetAuditClient } from "../task-working-set-audit.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { stubBrowserFetch } from "../../tests/browser-fetch.js";

/** Produces a fixed-width test hash spelling; it does not compute a content digest. */
const sha = (character: string) => character.repeat(64);

const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:43123",
  sessionAuthorization: "human-session",
  contractVersion: "1",
  serviceVersion: "1",
  instanceId: "instance-1",
};

/** Builds checkpoint, rehydration, and handover records with deliberate authority changes for summary-count assertions. */
function responseBody(): Record<string, unknown> {
  const reference = {
    referenceKind: "workspaceSnapshot",
    referenceId: "workspace:task:one",
    revision: "revision-1",
    projectId: "project:one",
    taskId: "task:one",
  };
  return {
    taskId: "task:one",
    latestSequence: 1,
    truncatedBeforeSequence: null,
    entries: [{
      sequence: 1,
      checkpointId: "checkpoint:one",
      predecessorCheckpointId: null,
      checkpointManifestSha256: `sha256:${sha("a")}`,
      taskVersion: 4,
      attemptId: "attempt:one",
      attemptVersion: 1,
      assignmentGeneration: 2,
      leaseId: "lease:one",
      leaseGeneration: 3,
      fence: 5,
      logicalAgentId: "agent:one",
      runtimeProfileId: "runtime:local",
      runtimeProfileVersion: "runtime:v1",
      modelProfileId: "model:gemma",
      modelProfileVersion: "model:v1",
      contextReceiptId: "receipt:source",
      contextReceiptHash: sha("b"),
      createdAtUnixMs: 1_787_900_000_000,
      retentionExpiresAtUnixMs: 1_788_000_000_000,
      subjectRevisions: [reference],
      sourceCoverage: {
        sourceKind: "taskActivity",
        fromSequence: 1,
        throughSequence: 8,
        coveredSourceHash: `sha256:${sha("c")}`,
        sources: [reference],
      },
      unresolvedItems: [{
        unresolvedItemId: "unresolved:one",
        kind: "unknownSideEffect",
        subjects: [reference],
        evidence: [],
      }],
      changedResources: [{ disposition: "changed", resource: reference }],
      integrity: {
        method: "signature",
        algorithm: "Ed25519",
        issuer: "installation:one",
        keyId: "key:one",
        signature: "signed-checkpoint",
      },
    }],
    rehydrations: [{
      eventId: "event:rehydration",
      projectFeedPosition: "18",
      receiptId: "receipt:rehydration",
      receiptHash: sha("d"),
      taskId: "task:one",
      taskVersion: 5,
      logicalAgentId: "agent:two",
      attemptId: "attempt:two",
      destination: "ollama:gemma4",
      createdAt: "2026-08-30T12:00:00.000Z",
      checkpointId: "checkpoint:one",
      checkpointSequence: 1,
      checkpointManifestSha256: `sha256:${sha("a")}`,
      coveredSourceHash: `sha256:${sha("c")}`,
      workingSetCompilerVersion: "compiler:v1",
      authorizationGeneration: 6,
      resourceVersions: [reference],
      invalidationDetailAvailable: true,
      authorityDelta: {
        checkpointId: "checkpoint:one",
        checkpointSequence: 1,
        hierarchyChanged: false,
        taskVersionChanged: true,
        attemptChanged: true,
        assignmentChanged: false,
        leaseChanged: true,
        fenceChanged: true,
        contextReceiptChanged: true,
      },
      memberDeltas: [{
        memberKind: "workUnit",
        memberId: "unit:one",
        standing: "stale",
        affectedResources: [reference],
      }],
      changedResourceWarnings: [{
        reference,
        currentRevision: "revision-2",
        standing: "stale",
      }],
      integrity: {
        algorithm: "Ed25519",
        issuer: "installation:one",
        keyId: "key:one",
        signature: "signed-receipt",
      },
    }],
    taskTransitions: [{
      eventId: "event:handover",
      taskVersion: 5,
      action: "handover",
      lifecycle: "READY",
      occurredAt: "2026-08-30T11:59:00.000Z",
      actor: { kind: "agent", id: "agent:manager" },
      assignmentGeneration: 3,
      owner: { kind: "agent", id: "agent:two" },
      submission: null,
    }],
  };
}

it("UI-157/NFR-MNT-001: task-working-set-audit scenario", async () => {
  {
    await assertUICase("loads and minimizes verified checkpoint, rehydration, and Task lineage", async () => {
        /** Returns fresh audit records while preserving the request for URL and authentication assertions. */
        const fetchPort = vi.fn(async () => new Response(
          JSON.stringify(responseBody()),
          { status: 200, headers: { "content-type": "application/json" } },
        ));
        const client = new TaskWorkingSetAuditClient(
          bootstrap,
          fetchPort as unknown as typeof fetch,
        );

        const view = await client.load("project:one", "task:one");

        expect(fetchPort).toHaveBeenCalledOnce();
        const [url, init] = fetchPort.mock.calls[0]! as unknown as [URL, RequestInit];
        expect(String(url)).toBe(
          "http://127.0.0.1:43123/projects/project%3Aone/tasks/task%3Aone/working-set-audit?limit=256",
        );
        expect(init).toMatchObject({
          method: "GET",
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          headers: {
            Accept: "application/json",
            "X-Orchestra-Session": "human-session",
          },
        });
        expect(view).toMatchObject({
          taskId: "task:one",
          latestSequence: 1,
          checkpoints: [{
            checkpointId: "checkpoint:one",
            unknownSideEffectCount: 1,
            subjectRevisionCount: 1,
            integrityAlgorithm: "Ed25519",
          }],
          rehydrations: [{
            receiptId: "receipt:rehydration",
            changedAuthorityCount: 5,
            staleMemberCount: 1,
            changedResourceWarningCount: 1,
          }],
          transitions: [{
            action: "handover",
            actorId: "agent:manager",
            ownerId: "agent:two",
          }],
        });
        expect(JSON.stringify(view)).not.toContain("referenceId");
        expect(JSON.stringify(view)).not.toContain("signed-checkpoint");
        expect(JSON.stringify(view)).not.toContain("signed-receipt");
      }, { before: [], after: [] });

    await assertUICase("returns an honest absence for an authorized Task without retained checkpoints", async () => {
        const client = new TaskWorkingSetAuditClient(
          bootstrap,
          vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
        );
        await expect(client.load("project:one", "task:one")).resolves.toBeNull();
      }, { before: [], after: [] });

    await assertUICase("fails closed when a semantic summary appears in the audit response", async () => {
        const body = responseBody();
        const entries = body["entries"] as Record<string, unknown>[];
        entries[0]!["summary"] = "private agent work summary";
        const client = new TaskWorkingSetAuditClient(
          bootstrap,
          vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
        );
        await expect(client.load("project:one", "task:one")).rejects.toThrow(
          "COCKPIT_WORKING_SET_AUDIT_INVALID_RESPONSE",
        );
      }, { before: [], after: [] });

    await assertUICase("the default transport is the WebView's fetch, called as a plain function", async () => {
        const { urls } = stubBrowserFetch(() => new Response(null, { status: 404 }));
        await expect(new TaskWorkingSetAuditClient(bootstrap).load("project:one", "task:one")).resolves.toBeNull();
        expect(urls).toHaveLength(1);
      }, { before: [], after: [() => vi.unstubAllGlobals()] });
  }
}, 120_000);
