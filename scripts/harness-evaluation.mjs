/** Score an isolated One shot run from the service's own Task records. Never interpret chat text as evidence. */
import { createHash } from "node:crypto";

const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const scene = /^scene-mcp:v1:[a-f0-9]{64}$/u;
const normalize = (path) => path.replace(/^output\//u, "");

/** Count overlapping permission waits only once. A stalled request may extend
 * observation by at most 20 minutes, without affecting the service policy. */
export function harnessBudget(records, start, now, turns) {
  const pending = new Map();
  const intervals = [];
  for (const row of records) {
    if (!row.requestId || !row.code?.startsWith("ACP_TOOL_PERMISSION_")) continue;
    const time = Date.parse(row.observedAt);
    if (!Number.isFinite(time) || time < start || time > now) continue;
    const interval = pending.get(row.requestId) ?? {};
    if (row.code === "ACP_TOOL_PERMISSION_WAITING") interval.from = time;
    if (row.code === "ACP_TOOL_PERMISSION_ALLOWED" || row.code === "ACP_TOOL_PERMISSION_STOPPED") {
      interval.to = time;
      // The start can rotate out of the bounded log before the decision arrives.
      if (Number.isFinite(row.durationMs)) interval.from ??= Math.max(start, time - row.durationMs);
    }
    pending.set(row.requestId, interval);
  }
  for (const { from, to = now } of pending.values()) {
    if (from !== undefined && to > from) intervals.push([from, to]);
  }
  let until = start;
  let permissionMs = 0;
  for (const [from, to] of intervals.sort(([a], [b]) => a - b)) {
    permissionMs += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  const allowance = Math.min(20 * 60_000, permissionMs);
  return { permissionMs, exhausted: now - start >= 40 * 60_000 + allowance || turns > 48 };
}

/** Preserve the difference between a settled project, a bound delivery and a human playtest. */
export async function evaluateHarnessRun(test, run, readOutput) {
  const gaps = new Set();
  const deliveries = run.receipts.filter((row) => row.policy === "projectOutput" || row.policy === "workspaceChanges");
  if (!run.phases?.length) gaps.add("missing-plan");
  if (run.project !== test.id || run.mode !== "oneShot" || run.openingMessages !== 1) gaps.add("unexpected-input");
  if (
    run.result !== "settled" ||
    !run.accepted ||
    !run.phases?.length ||
    run.phases.some((p) => p !== "done") ||
    run.waiting ||
    run.active ||
    !run.tasks.length ||
    run.tasks.some((t) => t !== "CLOSED")
  )
    gaps.add("unfinished");
  if (
    run.tasks.length !== run.receipts.length ||
    !deliveries.length ||
    new Set(run.receipts.map((row) => row.id)).size !== run.receipts.length
  )
    gaps.add("missing-task");
  let files = 0,
    passedChecks = 0,
    sceneProofs = 0,
    entryPoints = 0;
  for (const row of deliveries) {
    const { report } = row;
    if (!report?.attemptId || report.taskId !== row.id) {
      gaps.add("missing-report");
      continue;
    }
    const bound = new Map(
      report.files.filter((f) => row.evidenceRefs?.includes(f.referenceId)).map((f) => [f.path, f]),
    );
    const workspace = row.policy === "workspaceChanges";
    const commit =
      workspace && report.repositoryChanges?.mode === "commit" ? report.repositoryChanges.commitSha : undefined;
    const committed = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(commit ?? "");
    const passed = report.checks.filter(
      (c) =>
        c.outcome === "passed" &&
        row.checkRefs?.includes(c.referenceId) &&
        (committed || c.files.length > 0) &&
        c.files.every((path) => bound.has(path)),
    );
    if (!passed.length || report.checks.some((c) => c.required && !passed.includes(c))) gaps.add("unverified-check");
    passedChecks += passed.length;
    if (workspace && !committed) {
      if ([...bound.keys()].some((path) => /\.(?:html?|blend|glb)$/iu.test(path))) gaps.add("missing-revision");
      continue;
    }
    const source = workspace ? { commit } : row.source;
    if (!workspace && (!source?.submissionId || !source.outputRevision || source.workItemId !== row.id)) {
      gaps.add("missing-revision");
      continue;
    }
    const checked = new Set(passed.flatMap((c) => c.files));
    const submitted = new Set((row.files ?? []).map(normalize));
    const verified = new Set();
    for (const [path, file] of bound) {
      if ((!workspace && !submitted.has(normalize(path))) || !/\.(?:html?|blend|glb)$/iu.test(path)) continue;
      let bytes;
      try {
        bytes = await readOutput(source, path);
      } catch {
        gaps.add("unreadable-file");
        continue;
      }
      if (!bytes?.length || digest(bytes) !== file.digest) {
        gaps.add("changed-file");
        continue;
      }
      files++;
      verified.add(path);
      if (
        /\.html?$/iu.test(path) &&
        checked.has(path) &&
        /<(?:body|script|canvas|main|html)\b/iu.test(bytes.toString("utf8"))
      )
        entryPoints++;
    }
    const hasScene = passed.some(
      (c) =>
        c.name === "creative-3d" &&
        scene.test(c.referenceId) &&
        c.files.some(
          (path) =>
            verified.has(path) &&
            (path.endsWith(".blend") ||
              (path.endsWith(".glb") && verified.has(path.replace(/[^/]+$/u, "scene.blend")))),
        ),
    );
    if (hasScene) sceneProofs++;
  }
  if (!entryPoints) gaps.add("no-tested-page");
  if (test.blender && !sceneProofs) gaps.add("no-verified-blender-export");
  return {
    project: test.id,
    outcome: gaps.size ? "incomplete" : "delivery-verified",
    gaps: [...gaps],
    elapsedMs: run.elapsedMs,
    permissionMs: run.permissionMs,
    firstTaskMs: run.firstTaskMs,
    firstOutputMs: run.firstOutputMs,
    messages: run.openingMessages,
    tasks: run.tasks.length,
    turns: run.turns,
    totalAgentMs: run.totalAgentMs,
    timing: run.timing,
    passedChecks,
    files,
    sceneProofs,
    interactions: "unverified",
  };
}
