/**
 * PM-135: sample closed Tasks from a running local app through its authenticated CLI.
 * node app/src-tauri/scripts/replay-harness-history.mjs --read-only --project <name> [--project <name> ...]
 * Only the phase claim is synthetic. Replay each Task alone in memory, without sibling repairs
 * or phase decisions. Output counts describe report compatibility, never project completion.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const cli = resolve(import.meta.dirname, "../../../target/debug/orchestra.exe");
const digest = text => createHash("sha256").update(text).digest("hex");

function readCli(project, key) {
  const command = key === undefined ? ["tasks", "--all"] : ["task", key];
  const output = execFileSync(cli, ["--project", project, "--json", ...command], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 90_000, maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(output);
}

function selectedProjects(args) {
  const { values } = parseArgs({ args, options: {
    "read-only": { type: "boolean" }, project: { type: "string", multiple: true },
  } });
  const projects = new Set(values.project?.map(name => name.trim()));
  if (!values["read-only"] || !projects.size || projects.has("")) throw new Error("REPLAY_USAGE");
  return projects;
}

/** Read a bounded sample using the supplied synchronous CLI reader. Propagate unexpected read and proof errors. */
export async function replayHistory(projects, read) {
  const { phaseProof } = await import("../../../service/dist/application/project-plan-evidence.js");
  const { PLANNING_STAGE_ID, PROJECT_PLAN_LIMITS, ProjectPlanError } = await import("../../../service/dist/domain/index.js");
  const totals = { projects: projects.size, truncatedProjects: 0, details: 0, deliverables: 0,
    legacy: 0, proved: 0, refused: 0, checks: 0, sceneReceipts: 0,
    missingCheckRefs: { tested: 0, refused: 0 }, missingEvidenceRefs: { tested: 0, refused: 0 } };
  for (const project of projects) {
    const { tasks, truncated } = read(project);
    if (truncated) totals.truncatedProjects++;
    // Closed summaries omit the contract and resolution. Bound detail reads before filtering
    // by those fields. Request filing time is the timestamp available in the summary.
    const recent = tasks.filter(item => item.state === "CLOSED" && item.request?.stageId && item.request.stageId !== PLANNING_STAGE_ID)
      .sort((a, b) => (b.request.filedAt ?? "").localeCompare(a.request.filedAt ?? "") || b.key.localeCompare(a.key, "en", { numeric: true }))
      .slice(0, 4);
    for (const summary of recent) {
      if (!summary.key || summary.key.startsWith("-")) throw new Error("REPLAY_INVALID_TASK");
      const { item } = read(project, summary.key);
      totals.details++;
      if (item.id !== summary.id || item.key !== summary.key || item.request?.stageId !== summary.request.stageId ||
          item.state !== "CLOSED" || item.detail === "summary") throw new Error("REPLAY_STALE_TASK");
      const contract = item.executionContract;
      if (!["projectOutput", "workspaceChanges"].includes(contract?.artifactPolicy) ||
          !["COMPLETED", "VERIFIED", "FIXED"].includes(item.latestResolution?.code)) continue;
      totals.deliverables++;
      // A long contract line must fit the phase limit. Cite the Task explicitly so a shortened
      // line still binds to the same submission when the proof checks the wording.
      const criterion = contract.acceptanceCriteria[0].trim().replace(/\s+/gu, " ").slice(0, PROJECT_PLAN_LIMITS.doneWhen).trimEnd();
      const stage = { id: item.request.stageId, gate: "agent", doneWhen: [criterion] };
      function prove(record) {
        try {
          return phaseProof(stage, [{ criterion, met: true, note: item.key }], [record], digest);
        } catch (error) {
          if (error instanceof ProjectPlanError && error.code === "PLAN_STAGE_EVIDENCE_REQUIRED") return null;
          throw error;
        }
      }
      const proof = prove(item);
      if (proof === undefined) { totals.legacy++; continue; }
      if (proof === null) { totals.refused++; continue; }
      totals.proved++;
      totals.checks += proof.checks;
      totals.sceneReceipts += proof.sceneReceipts;
      // Test each omission independently against a proven original. A commit-only check can
      // still stand without evidenceRefs, so count only cases that need a file.
      const latest = item.submissions.at(-1);
      const passed = latest.workReport.checks.filter(check => check.outcome === "passed" && latest.checkRefs.includes(check.referenceId));
      function omit(field, counts) {
        const submissions = item.submissions.with(-1, { ...latest, [field]: [] });
        counts.tested++;
        if (prove({ ...item, submissions }) === null) counts.refused++;
      }
      omit("checkRefs", totals.missingCheckRefs);
      if (passed.every(check => check.files.length) || passed.some(check => check.required && check.files.length)) {
        omit("evidenceRefs", totals.missingEvidenceRefs);
      }
    }
  }
  return totals;
}

if (import.meta.main) {
  let failure = "Usage: node replay-harness-history.mjs --read-only --project <name> [--project <name> ...]";
  try {
    const projects = selectedProjects(process.argv.slice(2));
    failure = "History replay failed. Check the service build, debug CLI and running app.";
    const totals = await replayHistory(projects, readCli);
    process.stdout.write(JSON.stringify(totals) + "\n");
    if (!totals.deliverables || [totals.missingCheckRefs, totals.missingEvidenceRefs].some(row => row.tested !== row.refused)) {
      process.exitCode = 1;
    }
  } catch {
    // CLI errors, parse errors and Task refusals can all contain project content.
    process.stderr.write(failure + "\n");
    process.exitCode = 1;
  }
}
