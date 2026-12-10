/** Deliver typed Task questions, blockers and submissions with bounded retries that retain the same attempt-bound payload identity. */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { runtimeLimits } from "../runtime-host/runtime-limits.js";

const MAX_PREVIEW_EVIDENCE_BYTES = 256 * 1024;
const MAX_PREVIEW_EVIDENCE_RECORDS = 64;
const PREVIEW_EVIDENCE_PATH = resolve(
  process.cwd(),
  ".orchestra",
  "PREVIEW_EVIDENCE.jsonl",
);

const UPDATE_KIND = Object.freeze({
  completion: "submission",
  blocked: "blocked",
  question: "question",
});

/**
 * Deliver one explicit consultant terminal notification over the attempt-bound
 * loopback bridge. A provider’s ordinary final prose is not parsed into a report.
 */
export async function deliverTerminalNotification(
  notification,
  input,
  options = {},
) {
  const kind = UPDATE_KIND[notification];
  if (kind === undefined) throw new Error("AGENT_TERMINAL_KIND_INVALID");
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const evidenceRefs = [...new Set([
    ...(input.evidenceRefs ?? []),
    ...(kind === "submission"
      ? await previewEvidenceRefs(options.previewEvidencePath)
      : []),
  ])].slice(0, 64);
  const update = {
    ...(kind !== "submission" || input.repositoryChanges === undefined ? {} : { repositoryChanges: input.repositoryChanges }),
    ...(kind !== "submission" || input.reportOnly === undefined ? {} : { reportOnly: input.reportOnly }),
    ...(input.files === undefined ? {} : { files: input.files }),
    ...(input.checks === undefined ? {} : { checks: input.checks }),
    kind,
    summary: input.summary,
    artifactRefs: input.artifactRefs ?? [],
    checkRefs: input.checkRefs ?? [],
    evidenceRefs,
    risks: input.risks ?? [],
    ...(input.selfCheckReport === undefined ? {} : { selfCheckReport: input.selfCheckReport }),
    ...(input.reviewReport === undefined
      ? {}
      : { reviewReport: input.reviewReport }),
    ...(kind !== "question" || input.suggestedRespondent === undefined
      ? {}
      : { suggestedRespondent: input.suggestedRespondent }),
  };
  const idempotencyKey = `terminal-${createHash("sha256")
    .update(`${base}\u0000${token}\u0000${JSON.stringify(update)}`, "utf8")
    .digest("hex")
    .slice(0, 40)}`;
  const deadline = AbortSignal.timeout(runtimeLimits(options.environment).toolCallMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  // Up to three sends reuse the same payload/key so the service can reconcile a lost acknowledgement.
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await (options.fetchImpl ?? fetch)(new URL("/agent/v1/updates", base), {
        method: "POST",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...update, idempotencyKey }),
        signal: signal,
      });
    } catch (error) {
      if (attempt >= 2 || signal.aborted) throw error;
      await (options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(250 * (attempt + 1));
      continue;
    }
    if (response.ok) {
      try {
        const receipt = await response.json();
        const needsWork = kind === "submission" && receipt?.kind === "progress" && receipt?.outcome === "needsWork";
        if (response.status !== 202 || !receipt || (!needsWork && (receipt.kind !== kind || receipt.outcome !== undefined)) ||
            typeof receipt.eventRef !== "string" || !receipt.eventRef.length || receipt.eventRef.length > 512 ||
            typeof receipt.attemptId !== "string" || !receipt.attemptId.length || receipt.attemptId.length > 512) {
          throw new Error("AGENT_NOTIFICATION_RECEIPT_INVALID");
        }
        return { kind: receipt.kind, ...(receipt.outcome === undefined ? {} : { outcome: receipt.outcome }),
          ...(typeof receipt.guidance === "string" && receipt.guidance.length <= 4_096 ? { guidance: receipt.guidance } : {}),
          ...(typeof receipt.reasonCode === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(receipt.reasonCode) ? { reasonCode: receipt.reasonCode } : {}) };
      } catch {
        signal.throwIfAborted();
        if (attempt >= 2) throw new Error("AGENT_NOTIFICATION_RECEIPT_INVALID");
        await (options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(250 * (attempt + 1));
        continue;
      }
    }
    const code = await responseFailure(response);
    signal.throwIfAborted();
    if (attempt >= 2 || ![408, 429, 502, 503, 504].includes(response.status) || signal.aborted) throw new Error(code);
    await (options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))))(250 * (attempt + 1));
  }
}

/** Translate the accepted report outcome or typed rejection into MCP guidance, keeping incomplete work in the same Task. */
export async function terminalNotificationToolResult(notification, input, options = {}) {
  try {
    const receipt = await deliverTerminalNotification(notification, input, options);
    return {
      content: [{
        type: "text",
        text:
          receipt.outcome === "needsWork"
            ? receipt.guidance ?? "Report saved. This Task remains in progress because required checks or evidence are incomplete. Repair within the same Task and report the updated result; no separate Task or Manager approval is needed."
            : notification === "completion"
            ? `Completion notification accepted. The final report is durable; no separate checkpoint is needed.${input.repositoryChanges?.mode === "keepUncommitted" ? " Repository edits were intentionally left uncommitted and are not a mergeable submission." : ""} Stop this turn now.`
            : notification === "blocked"
              ? "Blocked notification accepted. Stop this turn and wait for the manager."
              : "Question recorded. Continue independent work within this Task; pause only the work that needs the answer.",
      }],
    };
  } catch (error) {
    const code = stableReasonCode(error, "AGENT_TERMINAL_NOTIFICATION_FAILED");
    return {
      isError: true,
      content: [{
        type: "text",
        text: ["AGENT_NOTIFICATION_TIMEOUT", "AGENT_NOTIFICATION_CANCELLED", "AGENT_NOTIFICATION_TRANSPORT_FAILED",
          "AGENT_NOTIFICATION_RECEIPT_INVALID", "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN"].includes(code) || /^AGENT_BRIDGE_HTTP_(?:408|429|5[0-9]{2})$/u.test(code)
          ? `${code}: Delivery acknowledgement is unavailable; the notification may already be saved. Read the current Task before changing or resubmitting its report. An identical notification reuses its request identity; do not repeat completed work or create replacement work because of this response.`
          : code === "CONSULTANT_TASK_REVIEW_SUPPORTING_REFERENCE_MISSING"
          ? `${code}: Every supportingCoordinates entry must also appear in this notification's top-level artifactRefs, checkRefs or evidenceRefs. Include only existing evidence; no references were added and the report was not accepted.`
          : code === "HUMAN_TASK_REQUIRED_SELF_CHECKS_MISSING_OR_FAILED"
            ? `${code}: Match TASK.json executionContract exactly: selfCheckReport.criteria needs one row per acceptanceCriteria entry, with its zero-based criterionIndex, passed=true, checkRef and evidenceRefs; selfCheckReport.evidence needs one row per evidenceRequirements entry with requirementIndex and refs. Include every cited checkRef in top-level checkRefs and every evidence ref in top-level evidenceRefs. Multiple checks for one criterion belong in that criterion's evidence, not extra criterion rows. Use only checks actually passed; report a blocker if a required check failed. This notification was not accepted.`
          : /^TASK_REPORT_FILE_[0-9]+_NOT_FOUND$/u.test(code)
            ? `${code}: A reported file is absent from this Task's workspace snapshot. Use existing workspace-relative paths in files, one path per entry; do not put paths or comma-separated lists in evidenceRefs.`
            : code === "TASK_REQUIRED_REPORTED_CHECK_NOT_PASSED"
              ? `${code}: A check marked required did not pass. Correct the actual failure or report the blocker; the completion was not accepted.`
              : code === "TASK_REPORT_PATH_OUTSIDE_WORKSPACE"
                ? `${code}: Use workspace-relative paths without drive letters or parent traversal.`
                : code === "CONSULTANT_TASK_REVIEW_REPORT_REQUIRED"
                  ? `${code}: This review Task needs a reviewReport whose kind matches TASK.json executionContract.reviewTask.kind. Add it and notify again in this same Task.`
                  : code,
      }],
    };
  }
}

/** Read a bounded local Preview receipt file and deduplicate well-formed evidence IDs; the service validates their authority. */
async function previewEvidenceRefs(overridePath) {
  const path = overridePath ?? PREVIEW_EVIDENCE_PATH;
  let metadata;
  try {
    metadata = await stat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw new Error("PREVIEW_EVIDENCE_RECEIPT_INVALID");
  }
  if (!metadata.isFile() || metadata.size > MAX_PREVIEW_EVIDENCE_BYTES) {
    throw new Error("PREVIEW_EVIDENCE_RECEIPT_INVALID");
  }
  try {

    const lines = (await readFile(path, "utf8"))
      .split(/\r?\n/u)
      .filter(Boolean);
    if (lines.length > MAX_PREVIEW_EVIDENCE_RECORDS) {
      throw new Error("PREVIEW_EVIDENCE_RECEIPT_INVALID");
    }
    return [...new Set(lines
      .map((line) => JSON.parse(line)?.evidenceRef)
      .filter((ref) =>
        typeof ref === "string" &&
        /^preview-verification:[a-f0-9]{64}$/u.test(ref)
      ))];
  } catch {
    throw new Error("PREVIEW_EVIDENCE_RECEIPT_INVALID");
  }
}

/** Prefer a bounded typed rejection code, falling back to HTTP status when the error body cannot be used. */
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

/** Expose only a compact uppercase reason code, otherwise use the supplied notification failure code. */
function stableReasonCode(error, fallback) {
  if (error?.name === "TimeoutError") return "AGENT_NOTIFICATION_TIMEOUT";
  if (error?.name === "AbortError") return "AGENT_NOTIFICATION_CANCELLED";
  if (error instanceof TypeError) return "AGENT_NOTIFICATION_TRANSPORT_FAILED";
  const message = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : fallback;
}
