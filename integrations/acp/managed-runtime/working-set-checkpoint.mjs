/** Persist semantic continuity checkpoints with predecessor fences and a bounded process-local cache for reconciling repeated appends. */

import { createHash } from "node:crypto";
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

const pendingOrCommitted = new Map();
const MAX_CACHED_BOUNDARIES = 128;
const DEFINITIVE_LINEAGE_CONFLICTS = new Set([
  "TASK_WORKING_SET_AUTHORITY_CHANGED",
  "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT",
  "TASK_WORKING_SET_PREDECESSOR_CONFLICT",
  "TASK_WORKING_SET_SEQUENCE_CONFLICT",
]);
const REFRESHABLE_LINEAGE_CONFLICTS = new Set([
  "TASK_WORKING_SET_PREDECESSOR_CONFLICT",
  "TASK_WORKING_SET_SEQUENCE_CONFLICT",
]);

/** Persist one bounded semantic working set over the attempt-scoped loopback bridge. */
export async function deliverWorkingSetCheckpoint(input, options = {}) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const deadline = AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs);
  options = { ...options, signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline };
  const fetchImpl = options.fetchImpl ?? fetch;
  const payload = canonicalCheckpointPayload(input);
  const semanticKey = createHash("sha256")
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
  const cacheKey = createHash("sha256")
    .update(`${base}\u0000${token}\u0000${semanticKey}`, "utf8")
    .digest("hex");
  const cached = pendingOrCommitted.get(cacheKey);
  let append = cached;
  let discovered;
  if (cached?.rejection !== undefined) {
    discovered = await discoverLatest(fetchImpl, base, token, options.signal);
    const expectedSequence = discovered.latest === null ? 1 : discovered.latest?.sequence + 1;
    const predecessorCheckpointId = discovered.latest === null ? null : discovered.latest?.checkpointId;
    if (discovered.taskId === cached.taskId && discovered.appendAuthorityHash === cached.appendAuthorityHash &&
        expectedSequence === cached.expectedSequence && predecessorCheckpointId === cached.predecessorCheckpointId) {
      throw new Error(cached.rejection);
    }
    pendingOrCommitted.delete(cacheKey);
    append = undefined;
  }
  if (cached?.result !== undefined) {
    discovered = await discoverLatest(fetchImpl, base, token, options.signal);
    if (
      discovered.taskId === cached.taskId &&
      discovered.appendAuthorityHash === cached.appendAuthorityHash &&
      discovered.latest?.checkpointId === cached.result.checkpointId &&
      discovered.latest?.sequence === cached.result.sequence
    ) {
      // Re-submit the exact idempotent append so the service, rather than this
      // process-local cache, revalidates current authority before acknowledgement.
      append = cached;
    } else {
      pendingOrCommitted.delete(cacheKey);
      append = undefined;
    }
  }
  if (append === undefined) {
    discovered ??= await discoverLatest(
      fetchImpl,
      base,
      token,
      options.signal,
    );
    const { taskId, appendAuthorityHash, latest } = discovered;
    const expectedSequence = latest === null ? 1 : latest?.sequence + 1;
    const predecessorCheckpointId = latest === null
      ? null
      : latest?.checkpointId;
    if (
      !Number.isSafeInteger(expectedSequence) ||
      expectedSequence < 1 ||
      typeof taskId !== "string" ||
      taskId.length === 0 ||
      (expectedSequence === 1
        ? predecessorCheckpointId !== null
        : typeof predecessorCheckpointId !== "string" ||
          predecessorCheckpointId.length === 0)
    ) {
      throw new Error("TASK_WORKING_SET_LATEST_INVALID");
    }
    append = checkpointAppend({ taskId, appendAuthorityHash, latest }, semanticKey);
    remember(cacheKey, append);
  }
  const response = await postCheckpoint(fetchImpl, base, token, append, payload, options.signal);
  if (!response.ok) {
    const reason = await responseFailure(response);
    if (reason === "TASK_WORKING_SET_IDEMPOTENCY_CONFLICT") {
      const recovered = await recoverCommittedSemanticCheckpoint({
        fetchImpl,
        base,
        token,
        signal: options.signal,
        append,
        semanticKey,
      });
      if (recovered !== null) {
        remember(cacheKey, { ...append, result: recovered });
        return structuredClone(recovered);
      }
    }
    if (REFRESHABLE_LINEAGE_CONFLICTS.has(reason)) {
      const refreshed = await discoverLatest(fetchImpl, base, token, options.signal, "checkpoint-conflict");
      if (refreshed.taskId !== append.taskId || refreshed.appendAuthorityHash !== append.appendAuthorityHash) {
        remember(cacheKey, { ...append, rejection: "TASK_WORKING_SET_AUTHORITY_CHANGED" });
        throw new Error("TASK_WORKING_SET_AUTHORITY_CHANGED");
      }
      const recovered = recoveredLatestCheckpoint(refreshed.latest, semanticKey);
      if (recovered !== null) {
        remember(cacheKey, { ...append, result: recovered });
        options.onRecoveryEvent?.("checkpoint-current");
        return structuredClone(recovered);
      }
      const rebased = checkpointAppend(refreshed, semanticKey);
      if (rebased.expectedSequence === append.expectedSequence &&
          rebased.predecessorCheckpointId === append.predecessorCheckpointId) {
        remember(cacheKey, { ...append, rejection: reason });
        throw new Error(reason);
      }
      options.onRecoveryEvent?.("checkpoint-rebased");
      const retry = await postCheckpoint(fetchImpl, base, token, rebased, payload, options.signal, true);
      if (!retry.ok) {
        const retryReason = await responseFailure(retry);
        if (DEFINITIVE_LINEAGE_CONFLICTS.has(retryReason)) {
          remember(cacheKey, { ...rebased, rejection: retryReason });
        }
        throw checkpointRefusal(retry, retryReason, rebased.taskId);
      }
      const result = await readCheckpointResult(retry, rebased);
      remember(cacheKey, { ...rebased, result });
      options.onRecoveryEvent?.("checkpoint-retry-succeeded");
      return structuredClone(result);
    }
    if (DEFINITIVE_LINEAGE_CONFLICTS.has(reason)) {
      remember(cacheKey, { ...append, rejection: reason });
    }
    throw checkpointRefusal(response, reason, append.taskId);
  }
  const result = await readCheckpointResult(response, append);
  remember(cacheKey, { ...append, result });
  return structuredClone(result);
}

/** Bind idempotency to both semantic content and the exact append boundary so a safe rebase receives a distinct key. */
function checkpointAppend(discovered, semanticKey) {
  const { taskId, appendAuthorityHash, latest } = discovered;
  const expectedSequence = latest === null ? 1 : latest?.sequence + 1;
  const predecessorCheckpointId = latest === null ? null : latest?.checkpointId;
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 1 ||
      typeof taskId !== "string" || taskId.length === 0 ||
      typeof appendAuthorityHash !== "string" || appendAuthorityHash.length === 0 ||
      (expectedSequence === 1 ? predecessorCheckpointId !== null :
        typeof predecessorCheckpointId !== "string" || predecessorCheckpointId.length === 0)) {
    throw new Error("TASK_WORKING_SET_LATEST_INVALID");
  }
  return {
    taskId,
    appendAuthorityHash,
    idempotencyKey: `working-set-${createHash("sha256")
      .update(`${taskId}:${appendAuthorityHash}:${expectedSequence}:${predecessorCheckpointId ?? "root"}:${semanticKey}`, "utf8")
      .digest("hex")
      .slice(0, 40)}`,
    expectedSequence,
    predecessorCheckpointId,
  };
}

/** Post one exact append. The recovery marker is operational metadata and never changes checkpoint semantics. */
function postCheckpoint(fetchImpl, base, token, append, payload, signal, rebased = false) {
  return fetchImpl(new URL("/agent/v1/task/working-set/checkpoints", base), {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(rebased ? { "X-Orchestra-Checkpoint-Recovery": "rebased" } : {}),
    },
    body: JSON.stringify({
      idempotencyKey: append.idempotencyKey,
      expectedSequence: append.expectedSequence,
      predecessorCheckpointId: append.predecessorCheckpointId,
      payload,
    }),
    signal,
  });
}

/** Treat a refreshed head with the same semantic hash as the already-durable result. */
function recoveredLatestCheckpoint(latest, semanticKey) {
  if (latest === null || typeof latest !== "object" ||
      typeof latest.checkpointId !== "string" || latest.checkpointId.length === 0 ||
      !Number.isSafeInteger(latest.sequence) || latest.sequence < 1 ||
      !/^sha256:[a-f0-9]{64}$/u.test(latest.checkpointManifestSha256) ||
      !Number.isSafeInteger(latest.retainedUntilUnixMs) || latest.retainedUntilUnixMs < 1 ||
      latest.semanticPayloadSha256 !== `sha256:${semanticKey}`) return null;
  return {
    checkpointId: latest.checkpointId,
    sequence: latest.sequence,
    checkpointManifestSha256: latest.checkpointManifestSha256,
    retainedUntilUnixMs: latest.retainedUntilUnixMs,
    recovered: true,
  };
}

/** Recover an idempotency conflict only when the current authority and predecessor identify the same already-committed semantic payload. */
async function recoverCommittedSemanticCheckpoint(input) {
  const discovered = await discoverLatest(
    input.fetchImpl,
    input.base,
    input.token,
    input.signal,
  );
  const latest = discovered.latest;
  if (
    discovered.taskId !== input.append.taskId ||
    discovered.appendAuthorityHash !== input.append.appendAuthorityHash ||
    latest === null ||
    typeof latest !== "object" ||
    latest.sequence !== input.append.expectedSequence - 1 ||
    typeof latest.checkpointId !== "string" ||
    latest.checkpointId.length === 0 ||
    latest.checkpointId !== input.append.predecessorCheckpointId ||
    !/^sha256:[a-f0-9]{64}$/u.test(latest.checkpointManifestSha256) ||
    !Number.isSafeInteger(latest.retainedUntilUnixMs) ||
    latest.retainedUntilUnixMs < 1 ||
    latest.semanticPayloadSha256 !== `sha256:${input.semanticKey}`
  ) {
    return null;
  }
  return {
    checkpointId: latest.checkpointId,
    sequence: latest.sequence,
    checkpointManifestSha256: latest.checkpointManifestSha256,
    retainedUntilUnixMs: latest.retainedUntilUnixMs,
    recovered: true,
  };
}

/** Select checkpoint fields and normalize optional evidence collections before hashing and persistence. */
function canonicalCheckpointPayload(input) {
  return {
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.files === undefined ? {} : { files: input.files }),
    ...(input.checks === undefined ? {} : { checks: input.checks }),
    workUnits: (input.workUnits ?? []).map((unit) => ({
      ...unit,
      evidence: unit.evidence ?? [],
    })),
    observations: (input.observations ?? []).map((observation) => ({
      ...observation,
      evidence: observation.evidence ?? [],
    })),
    verifications: (input.verifications ?? []).map((verification) => ({
      ...verification,
      limitations: verification.limitations ?? [],
    })),
    unresolvedItems: (input.unresolvedItems ?? []).map((item) => ({
      ...item,
      evidence: item.evidence ?? [],
    })),
    changedResources: input.changedResources ?? [],
    nextAction: input.nextAction,
  };
}

/** Produce deterministic checkpoint JSON with sorted object keys and safe-integer numbers, preserving array order. */
function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("TASK_WORKING_SET_PAYLOAD_INVALID");
    }
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value !== "object" || value === undefined) {
    throw new Error("TASK_WORKING_SET_PAYLOAD_INVALID");
  }
  const members = Object.keys(value)
    .sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${members.join(",")}}`;
}

/** Forward only known field coordinates and the Task identity from the authenticated append. */
function checkpointRefusal(response, reason, taskId) {
  const error = new Error(reason);
  if (reason !== "TASK_WORKING_SET_REFERENCE_UNAUTHORIZED") return error;
  const field = response.headers?.get?.("x-orchestra-checkpoint-field");
  if (typeof field === "string" && /^(?:workUnits|observations|verifications|unresolvedItems|changedResources)\[\d{1,3}\]\.(?:subject|subjects|evidence|receipt|resource)$/u.test(field)) {
    error.checkpointField = field;
  }
  if (typeof taskId === "string" && /^[a-zA-Z0-9:._-]{1,128}$/u.test(taskId)) error.currentTask = taskId;
  return error;
}

/** Help the owner correct the checkpoint without retrying or silently removing evidence. */
function referenceAdvice(error) {
  const field = error.checkpointField ?? "a structured reference";
  const workspace = error.currentTask ? ` The current workspaceSnapshot ID is workspace:${error.currentTask}.` : "";
  return `The checkpoint was rejected at ${field}.${workspace} Use only current Task references and observed workspace-relative files. For a progress note, send summary and nextAction with optional files and checks. Keep limitations and unknown effects explicit. Do not repeat the rejected input.`;
}

/** Acknowledge durable continuity state without treating it as Task completion, including optional-reference warnings. */
export async function workingSetCheckpointToolResult(input, options = {}) {
  try {
    const result = await deliverWorkingSetCheckpoint(input, options);
    return {
      content: [{
        type: "text",
        text: [
          `Working-set checkpoint ${result.checkpointId} sequence ${result.sequence} is durable.`,
          "This is continuity state only; continue the Task or use one terminal notification when the Task outcome is known.",
          ...(result.warnings?.length ? [`Unresolved optional references were preserved as notes, not verified evidence: ${result.warnings.join(", ")}.`] : []),
        ].join(" "),
      }],
    };
  } catch (error) {
    const reason = stableReasonCode(error, "TASK_WORKING_SET_CHECKPOINT_FAILED");
    if (reason === "TASK_WORKING_SET_REFERENCE_UNAUTHORIZED") {
      return { isError: true, content: [{ type: "text", text: reason + ". " + referenceAdvice(error) }] };
    }
    return {
      ...(DEFINITIVE_LINEAGE_CONFLICTS.has(reason) ? {} : { isError: true }),
      content: [{
        type: "text",
        text: DEFINITIVE_LINEAGE_CONFLICTS.has(reason)
          ? `${reason}: the checkpoint was rejected. Do not repeat unchanged checkpoint content; continue from current Task state or submit a materially updated checkpoint.`
          : ["TASK_WORKING_SET_CHECKPOINT_TIMEOUT", "TASK_WORKING_SET_CHECKPOINT_CANCELLED", "TASK_WORKING_SET_CHECKPOINT_TRANSPORT_FAILED"].includes(reason)
            ? `${reason}: The acknowledgement is unavailable; the checkpoint may already be durable. Read current working-set state before continuing. Retrying identical checkpoint content keeps its append identity; do not repeat completed work.`
            : reason,
      }],
    };
  }
}

/** Refresh insertion order and evict oldest cached boundaries once the process-local cache exceeds 128 entries. */
function remember(key, value) {
  pendingOrCommitted.delete(key);
  pendingOrCommitted.set(key, value);
  while (pendingOrCommitted.size > MAX_CACHED_BOUNDARIES) {
    pendingOrCommitted.delete(pendingOrCommitted.keys().next().value);
  }
}

/** Read current Task identity, append authority and latest checkpoint without HTTP cache reuse. */
async function discoverLatest(fetchImpl, base, token, signal, recovery) {
  const url = new URL("/agent/v1/task/working-set", base);
  if (recovery !== undefined) url.searchParams.set("recovery", recovery);
  const response = await fetchImpl(
    url,
    {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      cache: "no-store",
      signal,
    },
  );
  if (!response.ok) throw new Error(await responseFailure(response));
  const body = await response.json();
  const taskId = body?.taskId;
  const appendAuthorityHash = body?.appendAuthorityHash;
  const latest = body?.checkpoint;
  if (
    typeof taskId !== "string" ||
    taskId.length === 0 ||
    typeof appendAuthorityHash !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(appendAuthorityHash)
  ) {
    throw new Error("TASK_WORKING_SET_LATEST_INVALID");
  }
  return { taskId, appendAuthorityHash, latest };
}

/** Preserve bounded service rejection codes or use the HTTP status when no usable receipt exists. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    const code = payload?.code ?? payload?.error?.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code)) return code;
  } catch {
    // The stable HTTP status remains sufficient without a typed receipt.
  }
  return `AGENT_BRIDGE_HTTP_${response.status}`;
}

/** Require a well-formed receipt at the expected sequence and an HTTP status consistent with fresh versus recovered persistence. */
async function readCheckpointResult(response, append) {
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("TASK_WORKING_SET_CHECKPOINT_RECEIPT_INVALID");
  }
  if (
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    typeof result.checkpointId !== "string" ||
    result.checkpointId.length === 0 ||
    result.sequence !== append.expectedSequence ||
    !/^sha256:[a-f0-9]{64}$/u.test(result.checkpointManifestSha256) ||
    !Number.isSafeInteger(result.retainedUntilUnixMs) ||
    result.retainedUntilUnixMs < 1 ||
    typeof result.recovered !== "boolean" ||
    (result.warnings !== undefined && (!Array.isArray(result.warnings) ||
      result.warnings.length > 16_384 || result.warnings.some(value => typeof value !== "string" || value.length > 128))) ||
    response.status !== (result.recovered ? 200 : 201)
  ) {
    throw new Error("TASK_WORKING_SET_CHECKPOINT_RECEIPT_INVALID");
  }
  return result;
}

/** Expose compact typed checkpoint errors and suppress arbitrary exception text with the given fallback. */
function stableReasonCode(error, fallback) {
  if (error?.name === "TimeoutError") return "TASK_WORKING_SET_CHECKPOINT_TIMEOUT";
  if (error?.name === "AbortError") return "TASK_WORKING_SET_CHECKPOINT_CANCELLED";
  if (error instanceof TypeError) return "TASK_WORKING_SET_CHECKPOINT_TRANSPORT_FAILED";
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : fallback;
}
