// PM-121/125/126, FR-RUNTIME-003/008: immutable consultant/tool qualification cases.
const common = "This is a bounded consultant tool qualification in an isolated test project. Stay inside this exact Task. Do not create Tasks, install packages, use a browser or network research, publish, or write output files. Findings and actually observed self-checks in the typed summary are the evidence; use empty artifactRefs/checkRefs/evidenceRefs unless you actually obtained persisted reference IDs. Address every terminal summary to @manager. Stop after an accepted terminal notification.";
export const consultantScenarios = [
  { id: "completion", kind: "investigation", expected: ["submission"],
    description: `${common} Calculate 7 times 8 and verify by dividing the result by 8. Before submitting, use corpus_search to find this exact canonical Jira Task (take its ID from TASK.json), then corpus_fetch one returned Task result. Confirm that the fetched Task describes this arithmetic and report 56 with inverse check 56/8=7. No other research is needed.` },
  { id: "question", kind: "investigation", expected: ["question", "submission"],
    description: `${common} Report the token ALPHA using a required mode that has deliberately not been supplied. The only valid modes are compact (return ALPHA) and expanded (return ALPHA ALPHA). Mode choice belongs to the Manager, not you. Ask @manager which mode is required via notify_question, then stop; do not guess or complete. Once the committed Manager answer supplies the mode, continue this same Task, apply that mode, self-check the token count, and submit.` },
  { id: "blocked", kind: "investigation", expected: ["blocked"],
    description: `${common} Sum the values from required input missing-measurements.csv in this exact workspace. It is deliberately absent; no contents or alternative source have been supplied. Check this exact relative file once with PowerShell. If missing, report the concrete missing-input cause and that check via notify_blocked and stop. Do not invent data, create the file, ask another consultant, retry, or submit completion.` },
  { id: "rejection", kind: "test", expected: ["submission"],
    description: `${common} Perform one explicitly authorized negative schema test of notify_completion. First calculate 7*8=56 and inverse-check 56/8=7. Then call notify_completion once with a truthful @manager summary, artifactRefs containing exactly "invalid ref with spaces", and empty checkRefs/evidenceRefs. This intentionally malformed reference must be rejected; it is not a real artifact. If rejected, report that observed rejection and the arithmetic self-check in a corrected notify_completion call with all reference arrays empty, then stop. If the malformed call is accepted, stop immediately and do not issue a duplicate completion. Do not silently skip the negative test or repeat it.` },
];

export const consultantWorkspaceScenario = {
  id: "workspace", kind: "implementation", policy: "workspaceChanges", expected: ["submission"],
  description: "Implement one dependency-free JavaScript function clampFinite(value, min, max) in this assigned workspace. You choose source/test filenames and module layout. Inputs must all be finite numbers; throw TypeError for any non-number, NaN or infinity, and RangeError when min exceeds max. Return min below the interval, max above it, and value inside it, including equal bounds. Include and run Node built-in tests covering all these cases. This is one workspaceChanges source-patch Task: do not install packages, browse, publish, create shared output, create Tasks, or contact other agents. Validate Task liveness before work and after any rejected command. Submit actual test findings via notify_completion addressed to @manager, then stop. Use empty artifactRefs/checkRefs/evidenceRefs unless you actually obtained persisted reference IDs; do not invent references.",
};

export const consultantCheckpointScenario = {
  id: "checkpoint", kind: "investigation", expected: ["submission"],
  description: `${common} Calculate 2+3 and inverse-check the result by subtracting 3. Before completion, use checkpoint_working_set to durably record one completed arithmetic work unit and its observed finding for this exact Task. Use the current Task from TASK.json as the observed subject; do not invent persisted check/evidence IDs. This checkpoint is continuity, not the Task outcome: after its accepted receipt, submit the actual arithmetic and checkpoint findings via notify_completion and stop. Do not create private checkpoint files or additional work.`,
};

/** Enumerates consultant protocol comparison cases. */ export function consultantComparisonCases(scenarios, paired) {
  return scenarios.flatMap((scenario, index) => (paired
    ? index % 2 === 0 ? ["original", "compact"] : ["compact", "original"]
    : ["current"]).map((variant) => ({ scenario, variant })));
}

/** Builds the initial consultant assignment decision. */ export function initialConsultantDecision(scenario) {
  return { kind: "projectWork", intent: "Assign the bounded consultant qualification Task.",
    reply: "The exact test Task is assigned to Eli.",
    requirements: { desiredOutcome: scenario.description, requirements: [{ clientRef: "qualification",
      text: scenario.description, priority: "P1", priorityRationale: "Explicit private test scope." }], assumptions: [], openQuestions: [] },
    iteration: { title: "Consultant qualification", description: "One isolated bounded Task." },
    features: [{ clientRef: "qualification", action: "work", kind: scenario.kind, artifactPolicy: scenario.policy ?? "evidenceOnly",
      title: `Bounded consultant tool qualification: ${scenario.id}`, description: scenario.description, agentId: "eli",
      acceptanceCriteria: ["Execute the exact bounded test procedure in the description and report only actually observed findings.",
        "Use the specified typed terminal outcome, preserve exact Task authority, and stop after acceptance."], requirementRefs: ["qualification"],
      evidenceRequirements: ["Factual typed notification with observed checks; no fabricated persisted references."],
      stopCondition: "Stop after the appropriate accepted typed notification; resume only on an exact Manager answer." }] };
}

/** Builds the administrative closure decision for consultant work. */ export function closeConsultantDecision(items) {
  return { kind: "jiraActions", intent: "Accept the submitted Task administratively.", reply: "The submitted Task and its parents are closed.",
    actions: ["task", "feature", "iteration"].map((level) => {
      const item = items.find((candidate) => candidate.level === level);
      return { clientRef: `close-${level}`, action: "close", workItemId: item.id, expectedVersion: item.version,
        reason: "Accept the owner's typed completion submission.", downstreamAcknowledged: true };
    }) };
}

// ManagerTurnRequest carries typed attention in projectContext, not a top-level
// consultantUpdate field (that field belongs to the attention service input).
export function nextConsultantUpdate(input, observed) {
  const pending = input.projectContext.materialUpdates.filter((update) =>
    update.authorId === "eli" && ["question", "blocked", "submission"].includes(update.kind) &&
    !observed.some((previous) => previous.workItemId === update.workItemId &&
      previous.kind === update.kind && previous.committedAt === update.committedAt));
  if (pending.length !== 1) throw new Error("PROBE_EXPECTED_ONE_TYPED_CONSULTANT_UPDATE");
  return structuredClone(pending[0]);
}

/** Determines whether the consultant journey reached terminal state. */ export function consultantRunSettled(scenario, items, turns, updates, modelTurns) {
  if (modelTurns === 0 || turns.length !== modelTurns) return false;
  if (scenario.id === "blocked") return updates.length === 1 && turns.length === 1;
  return items.length === 3 && items.every(({ state }) => state === "CLOSED");
}
