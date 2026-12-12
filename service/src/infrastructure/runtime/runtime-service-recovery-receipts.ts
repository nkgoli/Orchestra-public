/** Inventory bounded runtime operation journals before continuation. ADR-388: an unobserved effect is reported, never replayed and never fenced. */
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Dirent } from "node:fs";
import type { AgentTaskBinding, AgentTerminalRequestReceipt } from "../../domain/index.js";
import { readOperatorFile } from "./operator-continuation-record.js";

/** Content-free inventory warnings never carry paths, execution content or provider output. */
export type RuntimeRecoveryWarningCallback = (code: string, counters: Readonly<Record<string, number>>) => void | Promise<void>;

/** Additive durable evidence; legacy submission proofs intentionally have no kind field. */
export type RuntimeRequestReceipt = AgentTerminalRequestReceipt | (AgentTerminalRequestReceipt & { readonly kind: "managerCommand" });
/** Read-only completed command/submission evidence; no callback may replay an operation or alter a receipt. */
export type RuntimeTerminalSubmissionLookup = (binding: AgentTaskBinding) => Promise<readonly RuntimeRequestReceipt[]>;

/** Diagnostic delivery cannot prevent the inventory or the continuation it reports on. */
export async function warnRecoveryInventory(onWarning: RuntimeRecoveryWarningCallback | undefined,
  code: string, counters: Readonly<Record<string, number>>): Promise<void> {
  try { await onWarning?.(code, counters); } catch { /* The inventory still completes. */ }
}

/**
 * ADR-388: count the sent operations whose outcome was never observed. Receipts are read, never rewritten,
 * removed or replayed. Exact completed Task and Agent evidence still settles its own receipt; an unreadable
 * or malformed receipt counts as unknown. The count reaches a content-free warning, not a refusal.
 */
export async function reportRuntimeOperationReceipts(directory: string, onWarning?: RuntimeRecoveryWarningCallback,
  terminalSubmissions?: RuntimeTerminalSubmissionLookup): Promise<number> {
  const files = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.name.startsWith("operation-"));
  if (files.length > 256) await warnRecoveryInventory(onWarning, "ACP_RUNTIME_MCP_RECEIPT_LIMIT",
    { receiptCount: files.length, advisoryThreshold: 256 });
  let unknown = 0;
  const receipts: Record<string, unknown>[] = [];
  for (const entry of files) {
    const receipt = await readReceipt(directory, entry);
    if (receipt === undefined) unknown += 1;
    else receipts.push(receipt);
  }
  // Keep the accepted replay as durable proof instead of rewriting older receipts.
  const accepted = new Set(receipts.filter(isAcceptedTerminalReceipt).map(terminalOperationKey).filter(key => key !== undefined));
  if (terminalSubmissions !== undefined && receipts.some(receipt => {
    const key = terminalOperationKey(receipt);
    return receipt["state"] === "dispatching" && ["submission", "managerCommand"].includes(receipt["kind"] as string) && key !== undefined && !accepted.has(key);
  })) {
    const binding = await descriptorBinding(directory);
    // Missing evidence only leaves the receipt unknown; a failed lookup never refuses continuation.
    const proofs = binding === undefined ? [] : await terminalSubmissions(binding).catch(() => []);
    for (const proof of proofs) {
      if (!isDeepStrictEqual(proof.binding, binding)) continue;
      const kind = "kind" in proof ? proof.kind : "submission";
      if (kind !== "submission" && kind !== "managerCommand") continue;
      const key = terminalOperationKey({ ...proof, kind, attemptId: binding!.attemptId });
      if (key !== undefined) accepted.add(key);
    }
  }
  for (const receipt of receipts) {
    if (["observed", "notDispatched"].includes(receipt["state"] as string) || isAcceptedTerminalReceipt(receipt)) continue;
    const key = receipt["state"] === "dispatching" ? terminalOperationKey(receipt) : undefined;
    if (key === undefined || !accepted.has(key)) unknown += 1;
  }
  if (unknown > 0) await warnRecoveryInventory(onWarning, "ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: unknown });
  return unknown;
}

/** A bounded regular receipt file of the current schema, or undefined; links and oversized files are never read. */
async function readReceipt(directory: string, entry: Dirent): Promise<Record<string, unknown> | undefined> {
  if (!entry.isFile() || entry.isSymbolicLink() || !/^operation-[a-f0-9-]{36}\.json$/u.test(entry.name)) return undefined;
  try {
    const path = join(directory, entry.name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return undefined;
    const bytes = await readFile(path);
    if (bytes.length > 4096) return undefined;
    const receipt = JSON.parse(bytes.toString("utf8")) as unknown;
    return receipt !== null && typeof receipt === "object" && !Array.isArray(receipt) &&
      (receipt as Record<string, unknown>)["schemaVersion"] === "orchestra.acp-proxy-operation.v1"
      ? receipt as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** The retained descriptor's exact five-field binding, or undefined when it cannot be read as one. */
async function descriptorBinding(directory: string): Promise<AgentTaskBinding | undefined> {
  try {
    const bytes = await readOperatorFile(directory, "connection.json", 4096);
    const descriptor = bytes && JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const candidate = descriptor?.["binding"];
    if (descriptor?.["schemaVersion"] !== "orchestra.acp-runtime-service.v1" || !candidate || typeof candidate !== "object" ||
        Array.isArray(candidate) || Object.keys(candidate).length !== 5 ||
        ["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"].some(key => {
          const value = (candidate as Record<string, unknown>)[key];
          return typeof value !== "string" || value.length === 0 || value.length > 512;
        })) return undefined;
    return candidate as AgentTaskBinding;
  } catch { return undefined; }
}

/** Only an identified request can match exact completed evidence; arbitrary MCP effects have no such proof. */
function terminalOperationKey(receipt: Record<string, unknown>): string | undefined {
  const identity = receipt["requestIdentityHash"], digest = receipt["requestDigest"], attemptId = receipt["attemptId"], kind = receipt["kind"];
  if (typeof identity !== "string" || !/^[a-f0-9]{64}$/u.test(identity) ||
      typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest) ||
      typeof attemptId !== "string" || attemptId.length === 0 || attemptId.length > 512 ||
      (kind !== "submission" && kind !== "blocked" && kind !== "managerCommand")) return undefined;
  return JSON.stringify([identity, digest, attemptId, kind]);
}

/**
 * ADR-258 retains the host's content-free receipt for an accepted `submission` or
 * `blocked` bridge update. Its outcome was observed (HTTP 202) and is durable in the
 * event store, so it settles the operation like `observed`; it is not an uncertain effect.
 */
function isAcceptedTerminalReceipt(receipt: Record<string, unknown>): boolean {
  return receipt["state"] === "terminalAccepted" && receipt["status"] === 202 &&
    (receipt["kind"] === "submission" || receipt["kind"] === "blocked") &&
    typeof receipt["attemptId"] === "string" && receipt["attemptId"].length > 0;
}

// Retry scans can span thousands of unrelated instances. Limit open files even on large installations.
const INSTANCE_READ_CONCURRENCY = 8;

/** Inspect every current and archived service for the exact predecessor, including legacy storage identities. */
export async function reportAttemptOperationReceipts(root: string, attemptId: string, onWarning?: RuntimeRecoveryWarningCallback,
  terminalSubmissions?: RuntimeTerminalSubmissionLookup): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true });
  if (entries.length > 10_000) await warnRecoveryInventory(onWarning, "ACP_RUNTIME_RECOVERY_SCAN_LIMIT",
    { attemptEntryCount: entries.length, advisoryThreshold: 10_000 });
  /** Keep descriptor and journal validation together, with an independent count per instance. */
  async function inspectInstance(entry: Dirent): Promise<number> {
    if (!/^[a-f0-9]{32}$/u.test(entry.name)) return 0;
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("ACP_RUNTIME_DESCRIPTOR_INVALID");
    let unknown = 0;
    const instance = join(root, entry.name);
    const services = await readdir(instance, { withFileTypes: true });
    if (services.length > 512) await warnRecoveryInventory(onWarning, "ACP_RUNTIME_RECOVERY_SCAN_LIMIT",
      { serviceEntryCount: services.length, advisoryThreshold: 512 });
    for (const service of services) {
      if (service.name !== "runtime-service" && !/^runtime-service-archive-[a-f0-9-]{36}$/u.test(service.name)) continue;
      if (!service.isDirectory() || service.isSymbolicLink()) throw new Error("ACP_RUNTIME_DESCRIPTOR_INVALID");
      const directory = join(instance, service.name);
      try {
        const path = join(directory, "connection.json");
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("ACP_RUNTIME_DESCRIPTOR_INVALID");
        const descriptor = JSON.parse(await readFile(path, "utf8")) as { binding?: { attemptId?: string } };
        // Each directory's own count stays out of the warning; the attempt's total is reported once below.
        if (descriptor.binding?.attemptId === attemptId) unknown += await reportRuntimeOperationReceipts(directory, async (code, counters) => {
          if (code !== "ACP_RUNTIME_MCP_OUTCOME_UNKNOWN") await warnRecoveryInventory(onWarning, code, counters);
        }, terminalSubmissions);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return unknown;
  }
  // Keep workers moving past slow archives. On failure stop taking entries, then drain
  // the outstanding reads before returning so a retry cannot pile up background scans.
  let next = 0, stopped = false;
  async function consume(): Promise<number> {
    let subtotal = 0;
    while (!stopped && next < entries.length) {
      const entry = entries[next++]!;
      try { subtotal += await inspectInstance(entry); }
      catch (error) { stopped = true; throw error; }
    }
    return subtotal;
  }
  const counts = await Promise.allSettled(Array.from({ length: Math.min(entries.length, INSTANCE_READ_CONCURRENCY) }, consume));
  let unknown = 0;
  for (const count of counts) {
    if (count.status === "rejected") throw count.reason;
    unknown += count.value;
  }
  if (unknown > 0) await warnRecoveryInventory(onWarning, "ACP_RUNTIME_MCP_OUTCOME_UNKNOWN", { unknownOperations: unknown });
  return unknown;
}

/**
 * ADR-388: what the agent reads first when its work continues after sent tool calls had no observed result. Receipts carry
 * no tool names or arguments, so the conversation and the checkout say which effects to check.
 */
export function unknownOutcomeNotice(count: number): string {
  const one = count === 1;
  return `[Orchestra] ${one ? "1 tool call" : `${count} tool calls`} sent before this work was interrupted never returned a result. `
    + `${one ? "It" : "They"} may or may not have taken effect, and Orchestra did not repeat ${one ? "it" : "them"}. `
    + "Before you repeat an interrupted action, check whether its effect already happened.";
}
