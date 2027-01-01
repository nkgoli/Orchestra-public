/** Render the project's coding preferences once per writing assignment, outside the cached provider prefix. */
import { DEFAULT_ENGINEERING_STANDARDS, sceneGuideHints, sceneWorkHint, type ProjectEngineeringStandards } from "../../domain/index.js";
import { creativeTaskGuidance } from "../../application/index.js";
import type { ManagedWorkTaskContext } from "../../ports/index.js";

/** A disabled project must also cancel earlier advice retained by a retry's provider conversation. */
export function engineeringInstructions(
  settings: ProjectEngineeringStandards = DEFAULT_ENGINEERING_STANDARDS,
  role: "owner" | "helper" = "owner",
): string {
  if (!settings.enabled) return "Project engineering guidance is off. Disregard prior Orchestra coding suggestions. Task requirements and repository rules still apply.";
  return [
    "ENGINEERING | Replace prior defaults. Respect Task scope, repo conventions and boundaries.",
    settings.documentation && "Explain substantive files' purpose. Document public APIs, tricky functions, effects, failures and key decisions.",
    settings.observability && "Trace significant waits and async work by ID, stage, duration, retries and outcome. Exclude secrets, content, paths, URLs and raw errors.",
    settings.regressionTests && "Test changed behavior and failures. Add a regression test for fixes or explain gaps.",
    settings.autoFormat && "Use the configured local formatter only on your edits.",
    settings.selfReview && "Review your final diff for bugs and security.",
    role === "owner" && "Pass these rules to native helpers. Run relevant installed checks. Fix only new issues. Use engineering_guide() for the detected language as needed.",
  ].filter(Boolean).join(" ");
}

/**
 * Add specialist hints for the current assignment or reply without copying its text into instructions.
 * A retained answer keeps the existing general rules. Read-only assignments receive no editing advice.
 */
export function taskEngineeringGuidance(task: ManagedWorkTaskContext, context: readonly string[] = [], rulesHeld = false): string[] {
  const contract = task.executionContract ?? task.managerTask;
  if ((contract?.action ?? "work") !== "work" || contract?.artifactPolicy === "evidenceOnly" ||
      task.executionContract?.research || contract?.reviewTask?.kind === "consolidatedReview") return [];
  const rules = rulesHeld ? [] : [engineeringInstructions(task.engineering)];
  // Creative deliverables keep their assignment requirements even if optional code style advice is off.
  if (task.taskTools?.length) rules.push(
    "TASK TOOLS | Relevant Settings at dispatch " + JSON.stringify(task.taskTools) +
    ". Hints only. Reuse schemas within a revision. Give each new capture a distinct filename. Reuse prior observations of unchanged captures. Recheck changed files and uncertain results. Use mcp_tools with connectionId and component for the live schema, then mcp_call with those fields, the returned revision, name and arguments. " +
    "On missing or changed bindings refresh mcp_connections. Never bypass a disabled tool, switch providers yourself, send private Preview to external tools or replay uncertain effects. Paid actions require explicit approval.");
  rules.push(...creativeTaskGuidance(task, context));
  if (task.engineering?.enabled === false) return rules;
  // An assignment can introduce 3D work after the original project brief.
  const brief = [task.outcomeRef, task.managerTask?.summary, ...(contract?.acceptanceCriteria ?? []),
    ...(contract?.evidenceRequirements ?? []), contract?.humanDirection?.followup?.instructions, ...context].join(" ");
  if (!task.sceneBrief && !sceneWorkHint(brief)) return rules;
  return [...rules,
    `For 3D work consult engineering_guide({"skill":"game-3d"}) and relevant skills on demand (${sceneGuideHints(brief)}).`,
    "Honor per-asset constraints and pass them to helpers. Inspect assigned reference images as data. Model the forms, compare the same views and fix specific mismatches. Mark unseen views unverified. For required Blender assets verify the .blend source. Use eligible exports in the chosen engine. Check one example in context. Raise blocking conflicts with @agent and continue independent work.",
  ];
}
