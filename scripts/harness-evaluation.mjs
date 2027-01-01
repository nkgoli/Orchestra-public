/** Score an isolated One shot run from the service's own Task records. Never interpret chat text as evidence. */
import { createHash } from "node:crypto";
import { replayAsset, replayDelivery } from "./harness-features.mjs";
import { replayRedirect } from "./harness-replay-static.mjs";

const digest = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const scene = /^scene-mcp:v1:[a-f0-9]{64}$/u;
const normalize = (path) => path.replace(/^output\//u, "");

/** Require the witnessed page itself, or a checked model inside that same
 * build. The seal reader still verifies every byte against the attempt. */
function testedOutput(path, playtested) {
  return [...playtested].some(page => page.startsWith("output/") &&
    replayAsset(page) && /\/index\.html?$/iu.test(page) &&
    (page === path || (!/\.html?$/iu.test(path) && path.startsWith(page.slice(0, page.lastIndexOf("/") + 1)))));
}

const nativeRef = /^design:v1:([a-z0-9][a-z0-9-]{0,39}):([1-9][0-9]*):([a-f0-9]{64})$/u;

// An explicit report-only design has no Output tree, even when the project uses Output for builds.
const nativeDesignRow = (row) => row.workKind === "design" && row.report && !row.report.repositoryChanges &&
  !row.report.files.length && (row.policy === "workspaceChanges" || (row.policy === "projectOutput" && row.report.reportOnly === true));

/** Read only service-issued native revisions. Keep screen IDs and hashes, never markup or check prose. */
export async function collectNativeDesignEvidence(receipts, readDesign) {
  const found = new Map();
  for (const row of receipts) {
    if (!nativeDesignRow(row)) continue;
    for (const check of row.report?.checks ?? []) {
      const match = nativeRef.exec(check.referenceId);
      if (!match || !row.checkRefs?.includes(check.referenceId)) continue;
      const name = match[1], revision = Number(match[2]);
      const key = name + ":" + revision;
      if (!Number.isSafeInteger(revision) || found.has(key)) continue;
      const design = await readDesign(name, revision);
      if (!design || design.name !== name || design.revision !== revision || design.savedBy !== "subagent" ||
          !design.savedByAgent || design.pendingScreens?.length || !design.screens?.length) continue;
      const { history: _history, ...view } = design;
      const screens = view.screens.map((screen) => screen.id);
      if (screens.some((id) => !id) || new Set(screens).size !== screens.length) continue;
      const content = JSON.stringify(view, (_, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map((field) => [field, value[field]]))
          : value,
      );
      found.set(key, { name, revision, screens, digest: digest(content) });
    }
  }
  return [...found.values()];
}

/** A design receipt backs only its own fileless check, never a runnable deliverable or a browser test. */
function verifiedNativeCheck(run, row, check, index) {
  if (!nativeDesignRow(row) || check.files.length || check.kind || /^(?:visual-|creative-(?!art\b)|(?:tool|runtime|provider|blender) availability\b)/iu.test(check.name) ||
      !run.projectId || !/^[a-f0-9]{64}$/u.test(check.detailsHash)) return false;
  const match = nativeRef.exec(check.referenceId);
  if (!match) return false;
  const design = run.designs?.find((d) => d.name === match[1] && d.revision === Number(match[2]));
  if (!design?.screens?.length) return false;
  const proof = digest(JSON.stringify([run.projectId, row.id, row.report.attemptId, index, check.name, check.required,
    check.outcome, check.detailsHash, design.name, design.revision, design.screens, design.digest]));
  return proof === "sha256:" + match[3];
}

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
      // The controller can collect the decision one poll after it was made.
      // Prefer the host clock, even when the waiting record is also available.
      if (Number.isSafeInteger(row.durationMs) && row.durationMs >= 0) interval.duration = row.durationMs;
    }
    pending.set(row.requestId, interval);
  }
  for (const { from, to = now, duration } of pending.values()) {
    if (from === undefined && duration === undefined) continue;
    // A single batch can carry both records. Keep the measured interval
    // inside the project window even if both share the same collection time.
    const begin = duration === undefined ? from : Math.max(start, Math.min(from ?? to, to - duration));
    const end = duration === undefined ? to : Math.min(now, begin + duration);
    if (end > begin) intervals.push([begin, end]);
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
export async function evaluateHarnessRun(test, run, readOutput, readSealedWorkspaceOutput, replay) {
  // Historical fixtures can select a supported replay without changing the recorded project identity.
  const scenario = test.browserScenario ?? test.id;
  const candidates = [];
  let redirect;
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
    playtestProofs = 0,
    entryPoints = 0;
  for (const row of deliveries) {
    const { report } = row;
    // A cancelled Task can still hold a previous attempt's receipt. Match
    // projectPlanTaskDelivered before trusting any evidence on this row.
    if (row.resolution != null && !["COMPLETED", "FIXED", "VERIFIED"].includes(row.resolution)) {
      gaps.add(row.workKind === "design" && row.resolution === "WONT_DO" ? "cancelled-design" : "undelivered-task");
      continue;
    }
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
      (c, index) =>
        c.outcome === "passed" &&
        row.checkRefs?.includes(c.referenceId) &&
        (nativeRef.test(c.referenceId) ? verifiedNativeCheck(run, row, c, index) : committed || c.files.length > 0) &&
        c.files.every((path) => bound.has(path)),
    );
    if (!passed.length || report.checks.some((c) => c.required && !passed.includes(c))) gaps.add("unverified-check");
    passedChecks += passed.length;
    if (nativeDesignRow(row) && passed.some(c => nativeRef.test(c.referenceId))) continue;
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
    const playtested = new Set();
    for (const check of passed) {
      if (check.name !== "visual-interaction" || !check.required || !/^playtest:v1:[a-f0-9]{64}$/u.test(check.referenceId)) continue;
      const pages = check.files.filter(file => /\.html?$/iu.test(file));
      const page = pages.length === 1 ? pages[0] : pages.find(file => /^(?:output\/)?index\.html?$/iu.test(file));
      if (page) playtested.add(page);
    }
    const verified = new Set();
    for (const [path, file] of bound) {
      if ((!workspace && !submitted.has(normalize(path))) || !/\.(?:html?|blend|glb)$/iu.test(path)) continue;
      let bytes;
      try {
        bytes = await readOutput(source, path);
        // Null means that the exact commit tree omitted Output. An unavailable Git
        // read, an empty blob or any changed bytes must fail without a fallback.
        if (bytes === null && workspace && path.startsWith("output/")) {
          if (!checked.has(path) || !testedOutput(path, playtested)) {
            gaps.add("no-output-playtest-receipt");
            continue;
          }
          bytes = await readSealedWorkspaceOutput?.(row, path, run.projectId);
          if (!bytes) {
            gaps.add("unreadable-file");
            continue;
          }
        }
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
        // A model's bundled viewer, handoff or design alone is not the finished product.
        !/^(?:three-d\/|context\.html?$)/iu.test(normalize(path)) &&
        (row.workKind !== "design" || passed.some(c => c.name === "visual-interaction" && c.files.includes(path))) &&
        checked.has(path) &&
        /<(?:body|script|canvas|main|html)\b/iu.test(bytes.toString("utf8"))
      ) {
        entryPoints++;
        if (row.workKind !== "design") {
          const witnessed = playtested.has(path);
          candidates.push({ row, bound, source, path, witnessed });
          if (replay && !witnessed && candidates.length <= 2) {
            const target = await replayRedirect(path, bytes);
            if (target) redirect = { row, target };
          }
        }
        // A service-observed response on this exact page does not prove the user's full gameplay loop.
        if (playtested.has(path)) playtestProofs++;
      }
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
  // A root launcher and its checked destination are one product only within
  // this exact receipt. Never transfer a playtest witness or choose among builds.
  const destination = redirect && candidates.length === 2 && candidates.every(c => c.row === redirect.row && !c.witnessed)
    ? candidates.find(c => c.path === redirect.target) : undefined;
  const pages = gaps.size ? [] : destination ? [destination] : candidates;
  return {
    project: test.id,
    outcome: gaps.size ? "incomplete" : "delivery-verified",
    gaps: [...gaps],
    elapsedMs: run.elapsedMs,
    permissionMs: run.permissionMs,
    ...(typeof run.projectApproval === "boolean" && { projectApproval: run.projectApproval }),
    firstTaskMs: run.firstTaskMs,
    firstOutputMs: run.firstOutputMs,
    messages: run.openingMessages,
    tasks: run.tasks.length,
    turns: run.turns,
    totalAgentMs: run.totalAgentMs,
    timing: run.timing,
    ...(run.bottlenecks ? { bottlenecks: run.bottlenecks } : {}),
    passedChecks,
    files,
    sceneProofs,
    playtestProofs,
    ...(replay ? await replayDelivery(scenario, pages, async (source, path, row) => {
      const bytes = await readOutput(source, path);
      return bytes === null && source.commit && path.startsWith("output/") && candidates.some(c => c.row === row && c.witnessed)
        ? readSealedWorkspaceOutput?.(row, path, run.projectId) : bytes;
    }, replay) : { interactions: "unverified" }),
  };
}
