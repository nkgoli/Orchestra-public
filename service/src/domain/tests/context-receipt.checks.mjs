/** Checks context selection and receipt binding with injected authorization, ranking, rendering, and signing ports. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  admitContextDispatch,
  compileContext,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies filtering before inspection, deterministic budgets, disclosure rules, exact authority lineage, and dispatch invalidation. */
export async function verifyContract() {

  /** Hashes fixture content and receipt preimages consistently across compilation runs. */
  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");

  const query = {
    tenantId: "tenant-1",
    projectId: "project-1",
    runId: "run-1",
    workItemId: "work-1",
    logicalAgentId: "agent-1",
    attemptId: "attempt-1",
    turnId: "turn-1",
    purpose: "implement",
    destination: "openai",
    operation: "responses.create",
    runFeedPosition: "42",
    assignmentVersion: 2,
    responsibilityVersion: 3,
    grantVersion: 4,
    membershipVersion: 5,
    policyVersion: "policy-6",
    destinationCapabilityVersion: "openai-7",
    compilerVersion: "compiler-1",
    rankingVersion: "ranker-1",
    rendererVersion: "renderer-1",
    tokenCounterVersion: "counter-1",
    adapterVersion: "adapter-1",
    invalidationPosition: "8",
    currentInvalidationPosition: "8",
    maxResults: 2,
    maxTokens: 12,
    createdAt: "2026-07-25T12:00:00.000Z",
  };

  /** Builds a current scoped record with matching content and digest before applying case overrides. */
  const candidate = (recordId, overrides = {}) => ({
    tenantId: "tenant-1",
    projectId: "project-1",
    recordId,
    version: 1,
    content: `content-${recordId}`,
    contentHash: digest(`content-${recordId}`),
    provenanceRef: `event:${recordId}`,
    classification: "internal",
    epistemicState: "verified",
    freshness: "current",
    ...overrides,
  });

  /** Supplies deterministic compiler dependencies; the signer is a test double, not an Ed25519 implementation. */
  function ports(overrides = {}) {
    return {
      authorize: () => ({
        allowed: true,
        reason: "AUTHORIZED",
        mayRevealExistence: true,
      }),
      score: (value) => Number(value.recordId.slice(-1)),
      countTokens: () => 5,
      render: (canonical) => `rendered:${canonical}`,
      digest,
      signer: {
        algorithm: "Ed25519",
        issuer: "orchestra-test",
        keyId: "key-1",
        sign: (preimage) => `sig:${digest(preimage)}`,
      },
      ...overrides,
    };
  }

  await assertContractCase("ADR-043: scope and authorization filter before rank, count, and render", () => {
    const calls = { authorize: [], score: [], count: 0, render: 0 };
    const compiled = compileContext(
      query,
      [
        candidate("record-1", { projectId: "other-project" }),
        candidate("record-2"),
        candidate("record-3"),
      ],
      ports({

        /** Records authorization before permitting only the third record. */
        authorize(value) {
          calls.authorize.push(value.recordId);
          return {
            allowed: value.recordId === "record-3",
            reason: value.recordId === "record-3" ? "AUTHORIZED" : "DENIED",
            mayRevealExistence: false,
          };
        },

        /** Records which authorized candidates reach ranking. */
        score(value) {
          calls.score.push(value.recordId);
          return 1;
        },

        /** Records counter invocation and assigns a fixed five-token cost. */
        countTokens() {
          calls.count += 1;
          return 5;
        },

        /** Records rendering while preserving the canonical input for assertions. */
        render(canonical) {
          calls.render += 1;
          return canonical;
        },
      }),
    );

    assert.deepEqual(calls.authorize, ["record-2", "record-3"]);
    assert.deepEqual(calls.score, ["record-3"]);
    assert.equal(calls.count, 1);
    assert.equal(calls.render, 1);
    assert.deepEqual(
      compiled.receipt.delivered.map((entry) => entry.recordId),
      ["record-3"],
    );
    assert.deepEqual(compiled.receipt.visibleExclusions, []);
    assert.equal(compiled.protectedAudit.length, 3);
  });

  await assertContractCase("ADR-043: selection is deterministic and bounded at item boundaries", () => {
    const inputs = [candidate("record-1"), candidate("record-3"), candidate("record-2")];
    const first = compileContext(query, inputs, ports());
    const reordered = compileContext(query, [...inputs].reverse(), ports());

    assert.deepEqual(first, reordered);
    assert.deepEqual(
      first.receipt.delivered.map((entry) => entry.recordId),
      ["record-3", "record-2"],
    );
    assert.equal(
      first.receipt.delivered.reduce((sum, entry) => sum + entry.tokenCount, 0),
      10,
    );
  });

  await assertContractCase("ADR-043: visible exclusions require independent existence disclosure", () => {
    const compiled = compileContext(
      query,
      [candidate("record-1"), candidate("record-2")],
      ports({

        /** Denies both records while permitting existence disclosure for only one. */
        authorize(value) {
          return {
            allowed: false,
            reason: "DENIED",
            mayRevealExistence: value.recordId === "record-2",
          };
        },
      }),
    );
    assert.deepEqual(compiled.receipt.visibleExclusions, [
      { recordId: "record-2", reason: "DENIED" },
    ]);
    assert.equal(
      JSON.stringify(compiled.receipt).includes("record-1"),
      false,
    );
  });

  await assertContractCase("ADR-043: receipt binds destination, policy, item order, and payload", () => {
    const inputs = [candidate("record-1"), candidate("record-2")];
    const baseline = compileContext(query, inputs, ports());
    const destination = compileContext(
      { ...query, destination: "anthropic" },
      inputs,
      ports(),
    );
    const policy = compileContext(
      { ...query, policyVersion: "policy-7" },
      inputs,
      ports(),
    );
    const content = compileContext(
      query,
      [
        candidate("record-1"),
        candidate("record-2", {
          content: "changed",
          contentHash: digest("changed"),
        }),
      ],
      ports(),
    );

    assert.notEqual(baseline.receipt.receiptHash, destination.receipt.receiptHash);
    assert.notEqual(baseline.receipt.receiptHash, policy.receipt.receiptHash);
    assert.notEqual(baseline.receipt.receiptHash, content.receipt.receiptHash);
    assert.notEqual(baseline.snapshot.signature, content.snapshot.signature);
  });

  await assertContractCase("ADR-042/043: signed snapshots and receipts preserve project-memory standing", () => {
    const compiled = compileContext(
      query,
      [candidate("record-1", {
        epistemicState: "unverified",
        itemKind: "projectMemory",
      })],
      ports(),
    );

    assert.equal(compiled.snapshot.items[0].epistemicState, "unverified");
    assert.equal(compiled.snapshot.items[0].itemKind, "projectMemory");
    assert.equal(compiled.receipt.delivered[0].itemKind, "projectMemory");
  });

  await assertContractCase("PM-108/ADR-053: Project Lead responsibility generation is receipt-bound", () => {
    const leadBinding = {
      bindingGeneration: 2,
      assignmentId: "assignment-lead",
      assignmentGeneration: 3,
      responsibilityAssignmentId: "responsibility-lead",
      responsibilityGeneration: 4,
      grantGeneration: 5,
    };
    const baseline = compileContext(
      { ...query, projectLeadBinding: leadBinding },
      [candidate("record-1")],
      ports(),
    );
    const replacement = compileContext(
      {
        ...query,
        projectLeadBinding: {
          ...leadBinding,
          bindingGeneration: 3,
        },
      },
      [candidate("record-1")],
      ports(),
    );

    assert.deepEqual(baseline.receipt.projectLeadBinding, leadBinding);
    assert.notEqual(
      baseline.receipt.receiptHash,
      replacement.receipt.receiptHash,
    );
  });

  await assertContractCase("PM-121/ADR-115: rehydrated working-set lineage is receipt-bound", () => {

    /** Creates a syntactically valid digest marker for working-set lineage comparisons. */
    const hash = (letter) => `sha256:${letter.repeat(64)}`;
    const workingSetBinding = {
      taskId: query.workItemId,
      taskVersion: 7,
      checkpointId: "checkpoint-3",
      checkpointSequence: 3,
      checkpointManifestSha256: hash("a"),
      coveredSourceHash: hash("b"),
      workingSetCompilerVersion: "working-set-compiler-v1",
      authorizationGeneration: 9,
      resourceVersions: [{
        referenceKind: "researchSource",
        referenceId: "source-1",
        revision: "source-revision-4",
        projectId: query.projectId,
        taskId: query.workItemId,
      }],
    };
    const baseline = compileContext(
      { ...query, workingSetBinding },
      [candidate("record-1")],
      ports(),
    );
    const nextCheckpoint = compileContext(
      {
        ...query,
        workingSetBinding: {
          ...workingSetBinding,
          checkpointId: "checkpoint-4",
          checkpointSequence: 4,
          checkpointManifestSha256: hash("c"),
        },
      },
      [candidate("record-1")],
      ports(),
    );
    const audited = compileContext(
      { ...query, workingSetBinding, workingSetAuditHash: "d".repeat(64) },
      [candidate("record-1")],
      ports(),
    );

    assert.deepEqual(baseline.receipt.workingSetBinding, workingSetBinding);
    assert.notEqual(baseline.receipt.receiptId, nextCheckpoint.receipt.receiptId);
    assert.notEqual(baseline.receipt.receiptHash, nextCheckpoint.receipt.receiptHash);
    assert.equal(audited.receipt.workingSetAuditHash, "d".repeat(64));
    assert.notEqual(baseline.receipt.receiptId, audited.receipt.receiptId);
    assert.throws(
      () => compileContext(
        { ...query, workingSetAuditHash: "d".repeat(64) },
        [candidate("record-1")],
        ports(),
      ),
      /workingSetAuditHash requires a working-set binding/u,
    );
  });

  await assertContractCase("ADR-115/NFR-SEC-001: working-set context cannot cross Task or project scope", () => {

    /** Creates a syntactically valid digest marker for working-set lineage comparisons. */
    const hash = (letter) => `sha256:${letter.repeat(64)}`;
    const binding = {
      taskId: query.workItemId,
      taskVersion: 1,
      checkpointId: "checkpoint-1",
      checkpointSequence: 1,
      checkpointManifestSha256: hash("a"),
      coveredSourceHash: hash("b"),
      workingSetCompilerVersion: "working-set-compiler-v1",
      authorizationGeneration: 1,
      resourceVersions: [{
        referenceKind: "datasetPartition",
        referenceId: "partition-1",
        revision: "revision-1",
        projectId: query.projectId,
        taskId: "another-task",
      }],
    };
    assert.throws(
      () => compileContext(
        { ...query, workingSetBinding: binding },
        [candidate("record-1")],
        ports(),
      ),
      /crosses the Task working-set scope/u,
    );
    assert.throws(
      () => compileContext(
        {
          ...query,
          workingSetBinding: {
            ...binding,
            taskId: "another-task",
            resourceVersions: [],
          },
        },
        [candidate("record-1")],
        ports(),
      ),
      /crossed its Task/u,
    );
  });

  await assertContractCase("ADR-043: dispatch fails closed unless committed, exact, and current", () => {
    const { receipt } = compileContext(query, [candidate("record-1")], ports());
    assert.doesNotThrow(() =>
      admitContextDispatch({
        receipt,
        receiptCommitted: true,
        renderedPayloadHash: receipt.renderedPayloadHash,
        currentInvalidationPosition: receipt.invalidationPosition,
      }),
    );
    assert.throws(
      () =>
        admitContextDispatch({
          receipt,
          receiptCommitted: false,
          renderedPayloadHash: receipt.renderedPayloadHash,
          currentInvalidationPosition: receipt.invalidationPosition,
        }),
      /not committed/,
    );
    assert.throws(
      () =>
        admitContextDispatch({
          receipt,
          receiptCommitted: true,
          renderedPayloadHash: "tampered",
          currentInvalidationPosition: receipt.invalidationPosition,
        }),
      /hash mismatch/,
    );
    assert.throws(
      () =>
        admitContextDispatch({
          receipt,
          receiptCommitted: true,
          renderedPayloadHash: receipt.renderedPayloadHash,
          currentInvalidationPosition: "9",
        }),
      /invalidated/,
    );
  });

  await assertContractCase("ADR-043: stale invalidation fails before candidate inspection", () => {
    let authorized = false;
    assert.throws(
      () =>
        compileContext(
          { ...query, currentInvalidationPosition: "9" },
          [candidate("record-1")],
          ports({

            /** Fails if an invalidation mismatch reaches candidate authorization. */
            authorize() {
              authorized = true;
              throw new Error("must not run");
            },
          }),
        ),
      /invalidation cursor/,
    );
    assert.equal(authorized, false);
  });
}
