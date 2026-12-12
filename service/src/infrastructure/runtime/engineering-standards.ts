/** Render the project's coding preferences once per writing assignment, outside the cached provider prefix. */
import { DEFAULT_ENGINEERING_STANDARDS, type ProjectEngineeringStandards } from "../../domain/index.js";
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

/** Preview, research and evidence-only assignments must never gain a reason to edit source. */
export function taskEngineeringGuidance(task: ManagedWorkTaskContext): string[] {
  const contract = task.executionContract ?? task.managerTask;
  if ((contract?.action ?? "work") !== "work" || contract?.artifactPolicy === "evidenceOnly" ||
      task.executionContract?.research || contract?.reviewTask?.kind === "consolidatedReview") return [];
  return [engineeringInstructions(task.engineering)];
}
