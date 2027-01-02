/** Aggregate content-free One shot measurements. Keep absent instrumentation distinct from zero. */
const count = value => Number.isSafeInteger(value) && value >= 0;

/** Reuse the original fixture names when comparing older local runs. Never accept arbitrary prompt text. */
export function namedScenario(test, quizName, fishName) {
  const name = test.id === "quiz" ? quizName : test.id === "koi" ? fishName : undefined;
  if (name === undefined) return test;
  if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/u.test(name)) throw new Error("INVALID_FIXTURE_NAME");
  if (test.id === "quiz") return { ...test, name, brief: test.brief.replace("Quick Maths", name) };
  return { ...test, brief: test.brief.replace("Sora", name), features: test.features.map(label => label.replace("Sora", name)) };
}

/** A shared account stop or an unavailable handoff cannot be solved by sending
 * more briefs to the same provider. Only inspect the settled, project-scoped case. */
export function providerStop(manager, tasks, records, idle = false) {
  const failed = manager?.state === "failed";
  // A restored "ready" roster can conceal a failed first turn. Only a settled project
  // with no Task and no newer dispatch or completion can use the diagnostic alone.
  const last = (failed || (idle && !tasks.length)) && records.findLast(r =>
    ["MANAGER_TURN_PROCESS_FAILED", "MANAGER_TURN_COMPLETED", "MANAGER_TURN_DISPATCHED"].includes(r.code));
  const cause = failed && (manager.reasonCode ?? last?.reasonCode);
  if (cause === "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED" ||
      last?.reasonCode === "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED" || tasks.some(t => t.usageLimit === "provider")) return "provider-limit";
  const signIn = ["PROJECT_RUNTIME_NOT_AUTHENTICATED", "AUTHENTICATION_REQUIRED", "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED"];
  if (signIn.includes(cause) || signIn.includes(last?.reasonCode) || tasks.some(t => t.signInRequired)) return "sign-in";
  if (!tasks.length && records.some(r => r.code === "ACP_TOOL_PERMISSION_STOPPED" &&
      (r.reasonCode === "ACP_PERMISSION_HEADLESS_POLICY" || r.reasonCode === "ACP_PERMISSION_ROLE_POLICY" ||
        r.reasonCode?.startsWith("ACP_PERMISSION_MUSE_"))) &&
      !records.some(r => r.code === "MANAGER_MCP_CALL_COMPLETED")) return "tool-unavailable";
  return undefined;
}

// Bound the retained trace to the records the timing and delivery reports use.
const metricCodes = new Set(["ACP_TURN_TIMING", "ACP_READ_COUNTS", "ACP_TOOL_TIMING", "ACP_TOOL_GROUP", "TASK_ACTIVATION_SLOT_ACQUIRED",
  "MANAGER_TURN_DISPATCHED", "MANAGER_MCP_CALL_COMPLETED", "MANAGER_MCP_CALL_REJECTED", "AGENT_TOOL_CALL_FAILED", "MCP_REQUEST_FINISHED",
  "MCP_REQUEST_FAILED", "MCP_LIVE_REQUEST_COMPLETED", "MCP_LIVE_REQUEST_FAILED"]);

/** Filter an already project-scoped trace before fixture shutdown. Preserve event order. */
export function metricRecords(records) {
  return records.filter(row => metricCodes.has(row.code));
}

// These are elapsed milestones from the brief, not additive CPU or provider times.
// In particular an asset Task can start before the Manager finishes the design.
function managerMilestones(after, start) {
  const elapsed = row => row ? Date.parse(row.observedAt) - start : null;
  const completed = after.filter(row => row.code === "MANAGER_MCP_CALL_COMPLETED");
  const first = stage => elapsed(completed.find(row => row.stage === stage));
  return {
    dispatchMs: elapsed(after.find(row => row.code === "MANAGER_TURN_DISPATCHED")),
    firstCallMs: elapsed(completed[0]),
    planMs: first("plan_edit"), mapMs: first("diagram_write"),
    designMs: elapsed(completed.find(row => ["design_write", "design_from_template", "design_screen_write"].includes(row.stage))),
    delegationMs: first("delegate_work"),
    turns: after.filter(row => row.code === "MANAGER_TURN_DISPATCHED").length || null,
  };
}

/** The service clock supplies the assignment boundary. Keep the slower polling milestone for earlier cohorts. */
export function measureEfficiency(records, start, usage, receipts = []) {
  const after = records.filter(r => Date.parse(r.observedAt) >= start);
  const slot = after.find(r => r.code === "TASK_ACTIVATION_SLOT_ACQUIRED");
  // A design Task may run first. Compare like work even if the Manager drew the design directly.
  const implementations = new Set(receipts.filter(row => row.workKind === "implementation" && row.id).map(row => row.id));
  const build = after.find(row => row.code === "TASK_ACTIVATION_SLOT_ACQUIRED" && implementations.has(row.workItemId));
  const first = slot ? after.slice(0, after.indexOf(slot)) : after;
  const commands = first.filter(r => r.code === "MANAGER_MCP_CALL_COMPLETED" || r.code === "MANAGER_MCP_CALL_REJECTED");
  const savedDesign = r => r.code === "MANAGER_MCP_CALL_COMPLETED" &&
    ["design_write", "design_from_template", "design_screen_write", "design_screen_edit"].includes(r.stage);
  const designSaves = commands.filter(savedDesign);
  // A private asset can start before any screens exist. Capture the final
  // Manager save before implementation even when it follows that first slot.
  const beforeBuild = build && (build === slot ? designSaves.at(-1) : after.slice(0, after.indexOf(build)).findLast(savedDesign));
  const queued = slot?.counters?.queuedToSlotMs;
  const untilSlot = slot && Date.parse(slot.observedAt) - start;
  const reads = after.filter(r => r.code === "ACP_READ_COUNTS" && count(r.counters?.observedReads) &&
    count(r.counters.repeatedReads) && r.counters.repeatedReads <= r.counters.observedReads);
  const total = field => reads.reduce((sum, row) => sum + row.counters[field], 0);
  const observed = total("observedReads"), repeated = total("repeatedReads");
  // Old and mixed traces cannot establish a zero. File reads may also arrive
  // through shell execution, so these series do not partition the legacy total.
  const readDetail = (n, r) => {
    if (!reads.every(({ counters: c }) => count(c[n]) && count(c[r]) && c[n] >= c[r] &&
      (n !== "observedStatusPolls" || (c[n] <= c.observedReads && c[r] <= c.repeatedReads)))) return null;
    const observed = total(n), repeated = total(r);
    return { observed, repeated, rate: observed ? repeated / observed : null };
  };
  // Count a completed MCP request only at the transport. The proxy, host and
  // tool stream may all observe the same call. Concurrent durations overlap.
  const calls = after.filter(r => r.code === "MCP_REQUEST_FINISHED" && r.stage === "tools_call" && count(r.durationMs));
  const tokenKeys = ["requestCount", "totalTokens", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
  return {
    manager: managerMilestones(after, start),
    start: { toSlotMs: untilSlot ?? null, toImplementationMs: build ? Date.parse(build.observedAt) - start : null,
      queueMs: count(queued) ? queued : null,
      beforeQueueMs: count(queued) && queued <= untilSlot ? untilSlot - queued : null,
      // A second save can be an intentional correction. Preserve the time of the
      // first design above and expose just the work before the first Task here.
      ...(build && { lastDesignBeforeImplementationMs: beforeBuild ? Date.parse(beforeBuild.observedAt) - start : null }),
      designSaves: designSaves.length,
      lastDesignMs: designSaves.length ? Date.parse(designSaves.at(-1).observedAt) - start : null,
      managerCalls: commands.length, planRejections: commands.filter(r => r.stage === "plan_edit" && r.code === "MANAGER_MCP_CALL_REJECTED").length,
      // The gateway can reject a malformed field before Manager dispatch. Keep these separate from admitted calls.
      planArgumentRejections: first.filter(r => r.code === "AGENT_TOOL_CALL_FAILED" &&
        r.stage?.startsWith("orchestra.plan_edit:") && r.reasonCode?.startsWith("TOOL_ARGUMENT_")).length,
      inventoryReads: commands.filter(r => ["read_project_context", "design_list", "diagram_list", "plan_read"].includes(r.stage)).length },
    mcp: calls.length ? { calls: calls.length, totalMs: calls.reduce((s, r) => s + r.durationMs, 0),
      slowCalls: calls.filter(r => r.durationMs >= 10_000).length,
      longestMs: calls.reduce((s, r) => Math.max(s, r.durationMs), 0) } : null,
    reads: reads.length ? { turns: reads.length, observed, repeated, rate: observed ? repeated / observed : null,
      files: readDetail("observedFileReads", "repeatedFileReads"),
      statusPolls: readDetail("observedStatusPolls", "repeatedStatusPolls"),
      imageViews: readDetail("observedImageViews", "repeatedImagePaths"),
    } : null,
    usage: usage?.requestCount > 0 && tokenKeys.every(key => count(usage[key])) && usage.totalTokens > 0
      ? Object.fromEntries(tokenKeys.map(key => [key, usage[key]])) : null,
  };
}
