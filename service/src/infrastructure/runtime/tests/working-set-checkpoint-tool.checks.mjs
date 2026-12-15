/** Working-set client contracts for semantic idempotency, lost acknowledgments and lineage changes. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  deliverWorkingSetCheckpoint,
  workingSetCheckpointToolResult,
} from "../../../../../integrations/acp/managed-runtime/working-set-checkpoint.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact append reuse, server revalidation, authority fencing and malformed receipt refusal. */
export async function verifyContract() {

  /** Build a minimal semantic checkpoint for one active implementation unit. */
  const semantic = (id) => ({
    workUnits: [{
      workUnitId: id,
      workKind: "implementation",
      label: "Continue the bounded implementation unit.",
      status: "active",
      subject: {
        referenceKind: "workspaceSnapshot",
        referenceId: "workspace:TASK-1",
      },
      evidence: [],
    }],
    nextAction: "Run the remaining self-check.",
  });

  /** Construct a stable digest-shaped append authority for each fixture. */
  const authorityHash = (letter = "a") => `sha256:${letter.repeat(64)}`;

  /** Build a complete server acknowledgment with retained manifest identity. */
  const checkpointReceipt = (checkpointId, sequence, recovered) => ({
    checkpointId,
    sequence,
    checkpointManifestSha256: `sha256:${"f".repeat(64)}`,
    retainedUntilUnixMs: 4_102_444_800_000,
    recovered,
  });

  /** Sort object keys recursively while retaining array order for semantic payload hashing. */
  function canonicalJson(value) {
    if (value === null) return "null";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
    }
    const members = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(",")}}`;
  }

  await assertContractCase("P10TERMINALDELIVERY-01/FR-RUNTIME-008: checkpoint discovery and append share the configured MCP deadline", async () => {
    const originalTimeout = AbortSignal.timeout, controller = new AbortController(), deadlines = [], signals = [];
    AbortSignal.timeout = ms => { deadlines.push(ms); return controller.signal; };
    try {
      const result = await deliverWorkingSetCheckpoint(semantic("configured-deadline"), {
        base: "http://127.0.0.1:1", token: "timeout-test",
        environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 600_000 }) },
        async fetchImpl(url, init) {
          signals.push(init.signal);
          return url.pathname.endsWith("/working-set")
            ? Response.json({ taskId: "TASK-configured", appendAuthorityHash: authorityHash(), checkpoint: null })
            : Response.json(checkpointReceipt("checkpoint:configured", 1, false), { status: 201 });
        },
      });
      assert.equal(result.sequence, 1);
      assert.deepEqual(deadlines, [600_000]);
      assert.equal(signals.length, 2);
      assert.equal(signals[0], signals[1], "discovery must not grant append a fresh allowance");
    } finally { AbortSignal.timeout = originalTimeout; }
  });
  await assertContractCase("ADR-115: provider-neutral checkpoint client discovers and appends exact lineage", async () => {
    const requests = [];
    const result = await deliverWorkingSetCheckpoint(semantic("unit-client-1"), {
      base: "http://127.0.0.1:1",
      token: "token",
      /** Record discovery and append requests, returning the next checkpoint in the advertised lineage. */

      async fetchImpl(url, init = {}) {
        requests.push({ url: url.pathname, init: structuredClone(init) });
        return url.pathname.endsWith("/working-set")
            ? Response.json({
              taskId: "TASK-1",
              appendAuthorityHash: authorityHash(),
              checkpoint: {
                checkpointId: "checkpoint:4",
                sequence: 4,
              },
            })
          : Response.json(
            checkpointReceipt("checkpoint:5", 5, false),
            { status: 201 },
          );
      },
    });

    assert.equal(result.sequence, 5);
    assert.equal(requests.length, 2);
    const append = JSON.parse(requests[1].init.body);
    assert.equal(append.expectedSequence, 5);
    assert.equal(append.predecessorCheckpointId, "checkpoint:4");
    assert.deepEqual(append.payload.observations, []);
    assert.deepEqual(append.payload.verifications, []);
    assert.match(requests[1].init.headers.Authorization, /^Bearer token$/u);
  });

  await assertContractCase("ADR-115: a failed response retries the same idempotent append without rediscovery", async () => {
    const bodies = [];
    let calls = 0;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token",
      /** Lose the first append response, then acknowledge recovery of the identical request. */

      async fetchImpl(url, init = {}) {
        calls += 1;
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-1",
            appendAuthorityHash: authorityHash("b"),
            checkpoint: null,
          });
        }
        bodies.push(init.body);
        return bodies.length === 1
          ? Response.json({ code: "CHECKPOINT_COMMIT_RESPONSE_LOST" }, { status: 503 })
          : Response.json(checkpointReceipt("checkpoint:1", 1, true));
      },
    };
    await assert.rejects(
      deliverWorkingSetCheckpoint(semantic("unit-client-retry"), options),
      /CHECKPOINT_COMMIT_RESPONSE_LOST/u,
    );
    const recovered = await deliverWorkingSetCheckpoint(
      semantic("unit-client-retry"),
      options,
    );
    assert.equal(recovered.recovered, true);
    assert.equal(calls, 3, "one discovery plus two append attempts");
    assert.equal(bodies[1], bodies[0]);
  });

  await assertContractCase("ADR-203: simple checkpoint input survives a lost acknowledgement without generated IDs", async () => {
    const bodies = [];
    const input = { summary: "Counter controls implemented.", files: ["script.js"],
      checks: [{ name: "button check", outcome: "passed", details: "Increase and reset passed." }], nextAction: "Finish styling." };
    const options = { base: "http://127.0.0.1:1", token: "simple-report-token", fetchImpl: async (url, init = {}) => {
      if (url.pathname.endsWith("/working-set")) return Response.json({ taskId: "TASK-SIMPLE", appendAuthorityHash: authorityHash(), checkpoint: null });
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1 ? Response.json({ code: "CHECKPOINT_COMMIT_RESPONSE_LOST" }, { status: 503 })
        : Response.json(checkpointReceipt("checkpoint:simple", 1, true));
    } };
    await assert.rejects(deliverWorkingSetCheckpoint(input, options), /CHECKPOINT_COMMIT_RESPONSE_LOST/u);
    assert.equal((await deliverWorkingSetCheckpoint(input, options)).recovered, true);
    assert.deepEqual(bodies[0], bodies[1]);
    assert.deepEqual(bodies[0].payload.files, input.files);
    assert.deepEqual(bodies[0].payload.checks, input.checks);
    assert.deepEqual(bodies[0].payload.workUnits, []);
  });

  await assertContractCase("ADR-115: a cached result is revalidated by an idempotent server append", async () => {
    const input = semantic("unit-server-revalidation");
    const bodies = [];
    let checkpoint = null;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-server-revalidation",
      /** Advertise the saved head and count repeated appends to distinguish initial storage from replay. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-REVALIDATE",
            appendAuthorityHash: authorityHash("9"),
            checkpoint,
          });
        }
        bodies.push(init.body);
        checkpoint = {
          checkpointId: "checkpoint:server-revalidation",
          sequence: 1,
        };
        return Response.json(
          checkpointReceipt(
            checkpoint.checkpointId,
            checkpoint.sequence,
            bodies.length > 1,
          ),
          { status: bodies.length > 1 ? 200 : 201 },
        );
      },
    };

    assert.equal(
      (await deliverWorkingSetCheckpoint(input, options)).recovered,
      false,
    );
    assert.equal(
      (await deliverWorkingSetCheckpoint(input, options)).recovered,
      true,
    );
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
  });

  await assertContractCase("ADR-115: omitted and explicit empty optional lists share one semantic append", async () => {
    const input = semantic("unit-canonical-empty-lists");
    const bodies = [];
    let checkpoint = null;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-canonical-empty-lists",
      /** Return one checkpoint identity for semantically equivalent omitted and empty lists. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-CANONICAL",
            appendAuthorityHash: authorityHash("8"),
            checkpoint,
          });
        }
        bodies.push(init.body);
        checkpoint = { checkpointId: "checkpoint:canonical", sequence: 1 };
        return Response.json(
          checkpointReceipt(checkpoint.checkpointId, 1, bodies.length > 1),
          { status: bodies.length > 1 ? 200 : 201 },
        );
      },
    };

    assert.equal((await deliverWorkingSetCheckpoint(input, options)).sequence, 1);
    assert.equal(
      (await deliverWorkingSetCheckpoint({
        ...input,
        observations: [],
        verifications: [],
        unresolvedItems: [],
        changedResources: [],
      }, options)).recovered,
      true,
    );
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
  });

  await assertContractCase("ADR-115: semantic idempotency is independent of JSON object key order", async () => {
    const input = semantic("unit-canonical-key-order");
    const reordered = {
      nextAction: input.nextAction,
      workUnits: [{
        evidence: [],
        subject: {
          referenceId: input.workUnits[0].subject.referenceId,
          referenceKind: input.workUnits[0].subject.referenceKind,
        },
        status: input.workUnits[0].status,
        label: input.workUnits[0].label,
        workKind: input.workUnits[0].workKind,
        workUnitId: input.workUnits[0].workUnitId,
      }],
    };
    const bodies = [];
    let checkpoint = null;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-canonical-key-order",
      /** Capture parsed appends to compare semantic keys independently of JSON property order. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-CANONICAL-ORDER",
            appendAuthorityHash: authorityHash("6"),
            checkpoint,
          });
        }
        bodies.push(JSON.parse(init.body));
        checkpoint = { checkpointId: "checkpoint:canonical-order", sequence: 1 };
        return Response.json(
          checkpointReceipt(checkpoint.checkpointId, 1, bodies.length > 1),
          { status: bodies.length > 1 ? 200 : 201 },
        );
      },
    };

    await deliverWorkingSetCheckpoint(input, options);
    await deliverWorkingSetCheckpoint(reordered, options);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].idempotencyKey, bodies[0].idempotencyKey);
    assert.notEqual(JSON.stringify(bodies[1].payload), JSON.stringify(bodies[0].payload));
  });

  await assertContractCase("ADR-115: omitted nested empty lists normalize before bridge append", async () => {
    const reference = {
      referenceKind: "workspaceSnapshot",
      referenceId: "workspace:TASK-NESTED",
    };
    let append;
    await deliverWorkingSetCheckpoint({
      workUnits: [{
        workUnitId: "unit-nested",
        workKind: "test",
        label: "Exercise nested optional lists.",
        status: "active",
        subject: reference,
      }],
      observations: [{
        observationId: "observation-nested",
        standing: "observation",
        summary: "The bridge receives canonical empty evidence.",
        subjects: [reference],
      }],
      verifications: [{
        verificationId: "verification-nested",
        checkKind: "runtimePreflight",
        outcome: "notRun",
        receipt: null,
      }],
      unresolvedItems: [{
        unresolvedItemId: "unresolved-nested",
        kind: "unknownSideEffect",
        summary: "Reconcile before retry.",
        subjects: [reference],
      }],
      nextAction: "Continue after the canonical append.",
    }, {
      base: "http://127.0.0.1:1",
      token: "token-nested-empty-lists",
      /** Capture the appended payload to inspect normalized nested optional lists. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-NESTED",
            appendAuthorityHash: authorityHash("3"),
            checkpoint: null,
          });
        }
        append = JSON.parse(init.body);
        return Response.json(
          checkpointReceipt("checkpoint:nested", 1, false),
          { status: 201 },
        );
      },
    });

    assert.deepEqual(append.payload.workUnits[0].evidence, []);
    assert.deepEqual(append.payload.observations[0].evidence, []);
    assert.deepEqual(append.payload.verifications[0].limitations, []);
    assert.deepEqual(append.payload.unresolvedItems[0].evidence, []);
  });

  await assertContractCase("ADR-115/FR-MEM-001: identical semantics revalidate the active Task before result reuse", async () => {
    const input = semantic("unit-cross-task-cache");
    const observed = [];

    /** Deliver identical checkpoint content under the selected token and currently reported task identity. */
    const invoke = (token, taskId) => deliverWorkingSetCheckpoint(input, {
      base: "http://127.0.0.1:1",
      token,
      /** Advertise the selected task and capture its checkpoint requests under a shared token. */

      async fetchImpl(url, init = {}) {
        observed.push({ token, path: url.pathname, body: init.body });
        return url.pathname.endsWith("/working-set")
          ? Response.json({
              taskId,
              appendAuthorityHash: authorityHash("c"),
              checkpoint: null,
            })
          : Response.json(
            checkpointReceipt(`checkpoint:${taskId}`, 1, false),
            { status: 201 },
          );
      },
    });

    const first = await invoke("token-shared", "TASK-A");
    const second = await invoke("token-shared", "TASK-B");
    assert.equal(first.checkpointId, "checkpoint:TASK-A");
    assert.equal(second.checkpointId, "checkpoint:TASK-B");
    assert.equal(observed.length, 4);
    const appendA = JSON.parse(observed[1].body);
    const appendB = JSON.parse(observed[3].body);
    assert.notEqual(appendA.idempotencyKey, appendB.idempotencyKey);
    assert.equal("taskId" in appendA, false);
    assert.equal("taskId" in appendB, false);
  });

  await assertContractCase("ADR-115: another MCP process recovers the same committed semantic append", async () => {
    const input = semantic("unit-cross-process-recovery");
    const canonicalPayload = {
      workUnits: input.workUnits,
      observations: [],
      verifications: [],
      unresolvedItems: [],
      changedResources: [],
      nextAction: input.nextAction,
    };
    const semanticPayloadSha256 = `sha256:${createHash("sha256")
      .update(canonicalJson(canonicalPayload), "utf8")
      .digest("hex")}`;
    const paths = [];
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-cross-process-recovery",
      /** Advertise the matching saved semantic hash, then force reconciliation through an idempotency conflict. */

      async fetchImpl(url, init = {}) {
        paths.push(url.pathname);
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-CROSS-PROCESS",
            appendAuthorityHash: authorityHash("d"),
            checkpoint: {
              checkpointId: "checkpoint:4",
              sequence: 4,
              checkpointManifestSha256: authorityHash("7"),
              retainedUntilUnixMs: 4_102_444_800_000,
              semanticPayloadSha256,
            },
          });
        }
        assert.equal(JSON.parse(init.body).expectedSequence, 5);
        return Response.json(
          { code: "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT" },
          { status: 409 },
        );
      },
    };

    const result = await deliverWorkingSetCheckpoint(input, options);
    assert.deepEqual(result, {
      checkpointId: "checkpoint:4",
      sequence: 4,
      checkpointManifestSha256: authorityHash("7"),
      retainedUntilUnixMs: 4_102_444_800_000,
      recovered: true,
    });
    assert.deepEqual(paths, [
      "/agent/v1/task/working-set",
      "/agent/v1/task/working-set/checkpoints",
      "/agent/v1/task/working-set",
    ]);
  });

  await assertContractCase("ADR-115: semantic recovery refuses a changed predecessor coordinate", async () => {
    const input = semantic("unit-cross-process-predecessor");
    const canonicalPayload = {
      workUnits: input.workUnits,
      observations: [],
      verifications: [],
      unresolvedItems: [],
      changedResources: [],
      nextAction: input.nextAction,
    };
    const semanticPayloadSha256 = `sha256:${createHash("sha256")
      .update(canonicalJson(canonicalPayload), "utf8")
      .digest("hex")}`;
    let discoveries = 0;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-cross-process-predecessor",

      /** Change the advertised predecessor between discovery and conflict reconciliation. */


      async fetchImpl(url) {
        if (url.pathname.endsWith("/working-set")) {
          discoveries += 1;
          return Response.json({
            taskId: "TASK-CROSS-PROCESS-PREDECESSOR",
            appendAuthorityHash: authorityHash("5"),
            checkpoint: {
              checkpointId: discoveries === 1
                ? "checkpoint:original-head"
                : "checkpoint:changed-head",
              sequence: 4,
              checkpointManifestSha256: authorityHash("4"),
              retainedUntilUnixMs: 4_102_444_800_000,
              semanticPayloadSha256,
            },
          });
        }
        return Response.json(
          { code: "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT" },
          { status: 409 },
        );
      },
    };

    await assert.rejects(
      deliverWorkingSetCheckpoint(input, options),
      /TASK_WORKING_SET_IDEMPOTENCY_CONFLICT/u,
    );
    assert.equal(discoveries, 2);
  });

  await assertContractCase("FR-RUNTIME-008: a transient lineage conflict refreshes and rebases once in the same call", async () => {
    const input = semantic("unit-lineage-conflict");
    const appends = [];
    let discoveryCount = 0;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-lineage-conflict",
      /** Reject the first stale sequence, then advertise the successor head for an explicit retry. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          discoveryCount += 1;
          return Response.json({
            taskId: "TASK-CONFLICT",
            appendAuthorityHash: authorityHash("e"),
            checkpoint: discoveryCount === 1
              ? null
              : { checkpointId: "checkpoint:1", sequence: 1 },
          });
        }
        appends.push(JSON.parse(init.body));
        return appends.length === 1
          ? Response.json(
              { code: "TASK_WORKING_SET_SEQUENCE_CONFLICT" },
              { status: 409 },
            )
          : Response.json(
            checkpointReceipt("checkpoint:2", 2, false),
            { status: 201 },
          );
      },
    };

    assert.equal((await deliverWorkingSetCheckpoint(input, options)).sequence, 2);
    assert.equal(discoveryCount, 2);
    assert.notEqual(appends[1].idempotencyKey, appends[0].idempotencyKey);
    assert.equal(appends[1].expectedSequence, 2);
    assert.equal(appends[1].predecessorCheckpointId, "checkpoint:1");
  });

  await assertContractCase("FR-RUNTIME-008: a refused checkpoint identifies the field and offers a safe summary without replay", async () => {
    for (const field of ["changedResources[1].resource", "private-value", null]) {
      let writes = 0;
      const result = await workingSetCheckpointToolResult(semantic("unit-rejected"), {
        base: "http://127.0.0.1:1", token: "checkpoint-reference-" + String(field),
        async fetchImpl(url) {
          if (url.pathname.endsWith("/working-set")) {
            return Response.json({ taskId: "task:current", appendAuthorityHash: authorityHash(), checkpoint: null });
          }
          writes++;
          return Response.json({ code: "TASK_WORKING_SET_REFERENCE_UNAUTHORIZED", message: "private-value" },
            { status: 403, headers: field ? { "X-Orchestra-Checkpoint-Field": field } : {} });
        },
      });
      assert.equal(writes, 1);
      assert.equal(result.isError, true);
      const advice = result.content[0].text;
      assert.match(advice, /TASK_WORKING_SET_REFERENCE_UNAUTHORIZED.*workspace:task:current.*summary and nextAction/u);
      assert.doesNotMatch(advice, /private-value/u);
      assert.equal(advice.includes("changedResources[1].resource"), field === "changedResources[1].resource");
    }
  });

  await assertContractCase("P10RETRYBUDGET-01/FR-RUNTIME-008: unchanged stable checkpoint rejection is not posted or signalled for replay twice", async () => {
    let discoveries = 0;
    let appends = 0;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-stable-checkpoint-rejection",
      async fetchImpl(url) {
        if (url.pathname.endsWith("/working-set")) {
          discoveries++;
          return Response.json({ taskId: "TASK-STABLE-CONFLICT", appendAuthorityHash: authorityHash("8"), checkpoint: null });
        }
        appends++;
        return Response.json({ code: "TASK_WORKING_SET_SEQUENCE_CONFLICT" }, { status: 409 });
      },
    };
    const input = semantic("unit-stable-checkpoint-rejection");
    const first = await workingSetCheckpointToolResult(input, options);
    const second = await workingSetCheckpointToolResult(input, options);
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    assert.match(second.content[0].text, /Do not repeat unchanged checkpoint content/u);
    assert.equal(appends, 1, "the identical rejected append is not posted again");
    assert.equal(discoveries, 3, "the first conflict and later replay each revalidate the unchanged boundary");
  });

  await assertContractCase("FR-RUNTIME-008: a refreshed identical semantic checkpoint is recovered without another append", async () => {
    const input = semantic("unit-lineage-semantic-recovery");
    const canonicalPayload = {
      workUnits: input.workUnits,
      observations: [],
      verifications: [],
      unresolvedItems: [],
      changedResources: [],
      nextAction: input.nextAction,
    };
    const semanticPayloadSha256 = `sha256:${createHash("sha256")
      .update(canonicalJson(canonicalPayload), "utf8").digest("hex")}`;
    let discoveries = 0;
    let appends = 0;
    const result = await deliverWorkingSetCheckpoint(input, {
      base: "http://127.0.0.1:1",
      token: "token-lineage-semantic-recovery",
      async fetchImpl(url) {
        if (url.pathname.endsWith("/working-set")) {
          discoveries += 1;
          return Response.json({
            taskId: "TASK-SEMANTIC-RECOVERY",
            appendAuthorityHash: authorityHash("4"),
            checkpoint: discoveries === 1 ? null : {
              checkpointId: "checkpoint:1",
              sequence: 1,
              checkpointManifestSha256: authorityHash("5"),
              retainedUntilUnixMs: 4_102_444_800_000,
              semanticPayloadSha256,
            },
          });
        }
        appends += 1;
        return Response.json({ code: "TASK_WORKING_SET_PREDECESSOR_CONFLICT" }, { status: 409 });
      },
    });
    assert.equal(result.recovered, true);
    assert.equal(result.sequence, 1);
    assert.equal(discoveries, 2);
    assert.equal(appends, 1);
  });

  await assertContractCase("FR-RUNTIME-008: authority conflicts are returned without a lineage retry", async () => {
    let discoveries = 0;
    let appends = 0;
    await assert.rejects(deliverWorkingSetCheckpoint(semantic("unit-authority-no-retry"), {
      base: "http://127.0.0.1:1",
      token: "token-authority-no-retry",
      async fetchImpl(url) {
        if (url.pathname.endsWith("/working-set")) {
          discoveries += 1;
          return Response.json({ taskId: "TASK-AUTHORITY-NO-RETRY", appendAuthorityHash: authorityHash("6"), checkpoint: null });
        }
        appends += 1;
        return Response.json({ code: "TASK_WORKING_SET_AUTHORITY_CHANGED" }, { status: 409 });
      },
    }), /TASK_WORKING_SET_AUTHORITY_CHANGED/u);
    assert.equal(discoveries, 1);
    assert.equal(appends, 1);
  });

  await assertContractCase("ADR-115: cache reuse is fenced by the complete append authority", async () => {
    const input = semantic("unit-authority-advanced");
    const appends = [];
    let appendCount = 0;
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-authority-advanced",
      /** Advance append authority after the first save to require a new semantic idempotency key. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-AUTHORITY",
            appendAuthorityHash: appendCount === 0
              ? authorityHash("f")
              : authorityHash("1"),
            checkpoint: appendCount === 0
              ? null
              : { checkpointId: "checkpoint:1", sequence: 1 },
          });
        }
        appends.push(JSON.parse(init.body));
        appendCount += 1;
        return Response.json(
          checkpointReceipt(`checkpoint:${appendCount}`, appendCount, false),
          { status: 201 },
        );
      },
    };

    assert.equal((await deliverWorkingSetCheckpoint(input, options)).sequence, 1);
    assert.equal((await deliverWorkingSetCheckpoint(input, options)).sequence, 2);
    assert.equal(appends.length, 2);
    assert.notEqual(appends[1].idempotencyKey, appends[0].idempotencyKey);
    assert.equal(appends[1].expectedSequence, 2);
    assert.equal(appends[1].predecessorCheckpointId, "checkpoint:1");
  });

  await assertContractCase("ADR-115: a malformed success receipt is retried without a false durable acknowledgement", async () => {
    const bodies = [];
    const options = {
      base: "http://127.0.0.1:1",
      token: "token-malformed-receipt",
      /** Return an incomplete success receipt first, then recover the identical append with a valid receipt. */

      async fetchImpl(url, init = {}) {
        if (url.pathname.endsWith("/working-set")) {
          return Response.json({
            taskId: "TASK-RECEIPT",
            appendAuthorityHash: authorityHash("2"),
            checkpoint: null,
          });
        }
        bodies.push(init.body);
        return bodies.length === 1
          ? Response.json({
              checkpointId: "checkpoint:1",
              sequence: 1,
              recovered: false,
            }, { status: 201 })
          : Response.json(checkpointReceipt("checkpoint:1", 1, true));
      },
    };

    await assert.rejects(
      deliverWorkingSetCheckpoint(semantic("unit-malformed-receipt"), options),
      /TASK_WORKING_SET_CHECKPOINT_RECEIPT_INVALID/u,
    );
    assert.equal(
      (await deliverWorkingSetCheckpoint(
        semantic("unit-malformed-receipt"),
        options,
      )).recovered,
      true,
    );
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
  });
}
