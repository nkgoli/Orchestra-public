/**
 * ADR-354: a research run on one Task. Its specification rides on the Task's execution contract;
 * its journal is an append-only aggregate whose every event carries one entry and the run's
 * bounded summary. Orchestra validates typed steps, measures time and compares results within a
 * stable evaluator series; the agent chooses each step and when useful work is finished.
 */
import type { JsonObject } from "./platform-event.js";

export const RESEARCH_RUN_EVENT_SCHEMA = "orchestra.research-run.transitioned.v1";
export const RESEARCH_RUN_AGGREGATE_TYPE = "researchRun";

export const RESEARCH_METHODS = ["sources", "experiments", "both"] as const;
export const RESEARCH_ATTEMPT_ROLES = ["baseline", "candidate"] as const;
export const RESEARCH_OUTCOMES = ["valid", "invalid", "crashed", "timedOut", "interrupted"] as const;
export const RESEARCH_STANDINGS = ["source", "inference", "contradiction", "unresolved"] as const;
export const RESEARCH_INSPECTIONS = ["read", "snippet", "failed"] as const;
export const RESEARCH_QUESTION_STATUSES = ["open", "supported", "contradicted", "unresolved"] as const;
export const RESEARCH_NOTE_KINDS = ["hypothesis", "rejected", "decision", "stopping"] as const;
export const RESEARCH_CONFIDENCE = ["low", "medium", "high"] as const;

export type ResearchMethod = typeof RESEARCH_METHODS[number];
export type ResearchAttemptRole = typeof RESEARCH_ATTEMPT_ROLES[number];
export type ResearchOutcome = typeof RESEARCH_OUTCOMES[number];
export type ResearchStanding = typeof RESEARCH_STANDINGS[number];
export type ResearchInspection = typeof RESEARCH_INSPECTIONS[number];
export type ResearchQuestionStatus = typeof RESEARCH_QUESTION_STATUSES[number];
export type ResearchNoteKind = typeof RESEARCH_NOTE_KINDS[number];
export type ResearchConfidence = typeof RESEARCH_CONFIDENCE[number];
export type ResearchPauseReason = "human" | "timeLimit" | "attemptLimit";
export type ResearchComparison = "baseline" | "improved" | "notImproved" | "ineligible";
/** Why a result can never become the best: not valid, fewer values than declared, over the per-attempt time, or an earlier series. */
export type ResearchIneligibility = "outcome" | "repeats" | "overtime" | "series";

/** How big each part of a run may grow; the summary stays bounded so every event can carry it. */
export const RESEARCH_RUN_LIMITS = {
  objective: 4_000, minutesMin: 5, minutesMax: 1_440, attemptsMin: 1, attemptsMax: 500,
  question: 1_000, criteria: 8, criterion: 300, scope: 1_000, freshness: 200,
  metric: 80, units: 24, command: 1_000, version: 120, environment: 300, attemptMinutes: 240, constraints: 8, constraint: 300,
  repeats: 20, hypothesis: 1_000, revision: 120, artifacts: 8, artifact: 512, notes: 1_000,
  claim: 2_000, sources: 8, sourceTitle: 200, sourceRef: 1_024, locator: 200, limitations: 1_000, links: 8,
  questionText: 300, questions: 32, noteText: 2_000, openAttempts: 8, summary: 280, steps: 10_000,
} as const;

/** The run as the human (or later the Agent) authored it on the Task's execution contract. */
export interface ResearchSpecification {
  readonly method: ResearchMethod;
  readonly objective: string;
  readonly maxMinutes: number;
  readonly maxAttempts: number;
}

/** A source behind a finding: what it is, where in it, and whether it was read, only seen as a snippet, or failed to load. */
export interface ResearchSource {
  readonly title: string;
  readonly ref: string;
  readonly locator?: string;
  readonly inspection: ResearchInspection;
}

/** A step the agent records, before Orchestra numbers, times and compares it. */
export type ResearchStepInput =
  | { readonly kind: "brief"; readonly question: string; readonly successCriteria: readonly string[]; readonly scope?: string; readonly freshness?: string }
  | { readonly kind: "evaluator"; readonly metric: string; readonly direction: "higher" | "lower"; readonly units?: string; readonly command: string;
      readonly evaluatorVersion: string; readonly environment?: string; readonly attemptMinutes: number; readonly constraints?: readonly string[];
      readonly repeats: number; readonly tolerance: number }
  | { readonly kind: "attempt"; readonly role: ResearchAttemptRole; readonly hypothesis: string; readonly revision?: string; readonly parent?: number }
  | { readonly kind: "result"; readonly attempt: number; readonly outcome: ResearchOutcome; readonly values?: readonly number[];
      readonly artifacts?: readonly string[]; readonly notes?: string }
  | { readonly kind: "finding"; readonly claim: string; readonly standing: ResearchStanding; readonly sources: readonly ResearchSource[];
      readonly limitations?: string; readonly questions?: readonly string[]; readonly basedOn?: readonly number[]; readonly confidence?: ResearchConfidence }
  | { readonly kind: "question"; readonly id: string; readonly text: string; readonly status: ResearchQuestionStatus; readonly findings?: readonly number[] }
  | { readonly kind: "note"; readonly noteKind: ResearchNoteKind; readonly text: string; readonly basedOn?: readonly number[] };

/** Who recorded an entry: the run's owner, the human, or Orchestra itself when a limit paused the run. */
export interface ResearchActor {
  readonly kind: "agent" | "human" | "system";
  readonly id: string;
}

export type ResearchControlAction = "started" | "paused" | "resumed" | "finishRequested" | "stopped";

/** One journal entry: its step number and time come from the service. */
export type ResearchJournalEntry = { readonly step: number; readonly at: string; readonly by: ResearchActor } & (
  | { readonly kind: "control"; readonly action: ResearchControlAction; readonly reason?: ResearchPauseReason;
      readonly maxMinutes?: number; readonly maxAttempts?: number }
  | (Extract<ResearchStepInput, { readonly kind: "brief" }> & { readonly version: number })
  | (Extract<ResearchStepInput, { readonly kind: "evaluator" }> & { readonly series: number })
  | (Extract<ResearchStepInput, { readonly kind: "attempt" }> & { readonly series: number })
  | (Extract<ResearchStepInput, { readonly kind: "result" }> & { readonly series: number; readonly role: ResearchAttemptRole; readonly elapsedMs: number;
      readonly value?: number; readonly comparison: ResearchComparison; readonly ineligible?: ResearchIneligibility })
  | Extract<ResearchStepInput, { readonly kind: "finding" }>
  | Extract<ResearchStepInput, { readonly kind: "question" }>
  | Extract<ResearchStepInput, { readonly kind: "note" }>
);

/** The current series' evaluator, as the summary keeps it. */
export interface ResearchEvaluatorSummary {
  readonly step: number;
  readonly metric: string;
  readonly direction: "higher" | "lower";
  readonly units?: string;
  readonly evaluatorVersion: string;
  readonly attemptMinutes: number;
  readonly repeats: number;
  readonly tolerance: number;
}

/** An attempt started without a result yet; after a crash it is reconciled before anything reruns. */
export interface ResearchOpenAttempt {
  readonly step: number;
  readonly role: ResearchAttemptRole;
  readonly series: number;
  readonly hypothesis: string;
  readonly revision?: string;
  readonly at: string;
}

/** A measured result in the current series: the baseline, or the best so far. */
export interface ResearchMeasured {
  readonly attempt: number;
  readonly result: number;
  readonly value: number;
  readonly revision?: string;
  readonly hypothesis?: string;
}

/** The run's bounded summary, carried by every event. */
export interface ResearchRunState {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string;
  /** The aggregate version, which is also the latest journal step. */
  readonly version: number;
  readonly method: ResearchMethod;
  readonly objective: string;
  readonly maxMinutes: number;
  readonly maxAttempts: number;
  readonly status: "running" | "paused" | "stopped";
  readonly pauseReason?: ResearchPauseReason;
  readonly finishRequested: boolean;
  readonly startedAt: string;
  /** Running time before `activeSince`; time counts only while the run is running. */
  readonly activeMs: number;
  readonly activeSince?: string;
  readonly briefVersion: number;
  readonly brief?: { readonly question: string; readonly successCriteria: readonly string[] };
  readonly series: number;
  readonly evaluator?: ResearchEvaluatorSummary;
  readonly attempts: number;
  readonly open: readonly ResearchOpenAttempt[];
  readonly baseline?: ResearchMeasured;
  readonly best?: ResearchMeasured;
  readonly results: { readonly valid: number; readonly ineligible: number; readonly improved: number };
  readonly findings: number;
  readonly sources: { readonly read: number; readonly snippet: number; readonly failed: number };
  readonly questions: readonly { readonly id: string; readonly text: string; readonly status: ResearchQuestionStatus }[];
  /** The latest step the owner recorded: the card's current action. */
  readonly latest?: { readonly step: number; readonly kind: string; readonly summary: string; readonly at: string };
  readonly latestFinding?: { readonly step: number; readonly claim: string; readonly standing: ResearchStanding; readonly sources: number };
}

export type ResearchRunAction = "started" | "stepRecorded" | "paused" | "resumed" | "finishRequested" | "stopped";

/** One committed change: its journal entry and the run's next summary. */
export interface ResearchRunTransition {
  readonly type: typeof RESEARCH_RUN_EVENT_SCHEMA;
  readonly action: ResearchRunAction;
  readonly previousVersion: number;
  readonly entry: ResearchJournalEntry;
  readonly state: ResearchRunState;
}

/** A refused step or command. `pause` names the limit that pauses the run as it is refused. */
export class ResearchRunError extends Error {
  override readonly name = "ResearchRunError";

  /** Carries a stable reason code, such as RESEARCH_BASELINE_REQUIRED. */
  constructor(readonly code: string, readonly pause?: ResearchPauseReason) {
    super(code);
  }
}

const TEXT = /^[^\s\u0000-\u001f\u007f](?:[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*[^\s\u0000-\u001f\u007f])?$/u;
const QUESTION_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/** The aggregate that holds one Task's run. */
export function researchRunAggregateId(projectId: string, taskId: string): string {
  return `${projectId}:${taskId}`;
}

/** Validates a run's specification from an execution contract. */
export function parseResearchSpecification(value: unknown): ResearchSpecification {
  const input = record(value, "RESEARCH_SPECIFICATION_INVALID");
  only(input, ["method", "objective", "maxMinutes", "maxAttempts"], "RESEARCH_SPECIFICATION_INVALID");
  return { ...parseResearchOptions({ method: input["method"], maxMinutes: input["maxMinutes"], maxAttempts: input["maxAttempts"] }),
    objective: text(input["objective"], RESEARCH_RUN_LIMITS.objective, "RESEARCH_SPECIFICATION_INVALID") };
}

/** The human's choices in the composer: the method and the run's two limits. */
export function parseResearchOptions(value: unknown): Omit<ResearchSpecification, "objective"> {
  const input = record(value, "RESEARCH_OPTIONS_INVALID");
  only(input, ["method", "maxMinutes", "maxAttempts"], "RESEARCH_OPTIONS_INVALID");
  if (!RESEARCH_METHODS.includes(input["method"] as ResearchMethod)) throw new ResearchRunError("RESEARCH_METHOD_INVALID");
  return { method: input["method"] as ResearchMethod,
    maxMinutes: integer(input["maxMinutes"], RESEARCH_RUN_LIMITS.minutesMin, RESEARCH_RUN_LIMITS.minutesMax, "RESEARCH_LIMITS_INVALID"),
    maxAttempts: integer(input["maxAttempts"], RESEARCH_RUN_LIMITS.attemptsMin, RESEARCH_RUN_LIMITS.attemptsMax, "RESEARCH_LIMITS_INVALID") };
}

/** Validates one step from the agent and returns it in canonical form: trimmed text, defaults filled. */
export function parseResearchStep(value: unknown): ResearchStepInput {
  const input = record(value, "RESEARCH_STEP_INVALID");
  const L = RESEARCH_RUN_LIMITS;
  switch (input["kind"]) {
    case "brief": {
      only(input, ["kind", "question", "successCriteria", "scope", "freshness"]);
      const scope = optionalText(input["scope"], L.scope), freshness = optionalText(input["freshness"], L.freshness);
      return { kind: "brief", question: text(input["question"], L.question), successCriteria: texts(input["successCriteria"], 1, L.criteria, L.criterion),
        ...(scope === undefined ? {} : { scope }), ...(freshness === undefined ? {} : { freshness }) };
    }
    case "evaluator": {
      only(input, ["kind", "metric", "direction", "units", "command", "evaluatorVersion", "environment", "attemptMinutes", "constraints", "repeats", "tolerance"]);
      if (input["direction"] !== "higher" && input["direction"] !== "lower") throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const units = optionalText(input["units"], L.units), environment = optionalText(input["environment"], L.environment);
      const constraints = input["constraints"] === undefined ? undefined : texts(input["constraints"], 0, L.constraints, L.constraint);
      const tolerance = input["tolerance"] ?? 0;
      if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      return { kind: "evaluator", metric: text(input["metric"], L.metric), direction: input["direction"], ...(units === undefined ? {} : { units }),
        command: text(input["command"], L.command), evaluatorVersion: text(input["evaluatorVersion"], L.version), ...(environment === undefined ? {} : { environment }),
        attemptMinutes: integer(input["attemptMinutes"], 1, L.attemptMinutes), ...(constraints === undefined || constraints.length === 0 ? {} : { constraints }),
        repeats: integer(input["repeats"] ?? 1, 1, L.repeats), tolerance };
    }
    case "attempt": {
      only(input, ["kind", "role", "hypothesis", "revision", "parent"]);
      if (!RESEARCH_ATTEMPT_ROLES.includes(input["role"] as ResearchAttemptRole)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const revision = optionalText(input["revision"], L.revision);
      const parent = input["parent"] === undefined ? undefined : integer(input["parent"], 1, L.steps);
      return { kind: "attempt", role: input["role"] as ResearchAttemptRole, hypothesis: text(input["hypothesis"], L.hypothesis),
        ...(revision === undefined ? {} : { revision }), ...(parent === undefined ? {} : { parent }) };
    }
    case "result": {
      only(input, ["kind", "attempt", "outcome", "values", "artifacts", "notes"]);
      if (!RESEARCH_OUTCOMES.includes(input["outcome"] as ResearchOutcome)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const outcome = input["outcome"] as ResearchOutcome;
      const values = input["values"] === undefined ? undefined : numbers(input["values"]);
      const artifacts = input["artifacts"] === undefined ? undefined : texts(input["artifacts"], 0, L.artifacts, L.artifact);
      const notes = optionalText(input["notes"], L.notes);
      // A measured result names the evaluation it came from, so the claim can be checked.
      if (outcome === "valid" && (values === undefined || values.length === 0)) throw new ResearchRunError("RESEARCH_RESULT_VALUES_REQUIRED");
      if (outcome === "valid" && (artifacts === undefined || artifacts.length === 0)) throw new ResearchRunError("RESEARCH_EVALUATION_ARTIFACT_REQUIRED");
      return { kind: "result", attempt: integer(input["attempt"], 1, L.steps), outcome,
        ...(values === undefined ? {} : { values }), ...(artifacts === undefined || artifacts.length === 0 ? {} : { artifacts }),
        ...(notes === undefined ? {} : { notes }) };
    }
    case "finding": {
      only(input, ["kind", "claim", "standing", "sources", "limitations", "questions", "basedOn", "confidence"]);
      if (!RESEARCH_STANDINGS.includes(input["standing"] as ResearchStanding)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const standing = input["standing"] as ResearchStanding;
      const sourcesValue = input["sources"] ?? [];
      if (!Array.isArray(sourcesValue) || sourcesValue.length > L.sources) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const sources = sourcesValue.map((entry): ResearchSource => {
        const source = record(entry, "RESEARCH_STEP_INVALID");
        only(source, ["title", "ref", "locator", "inspection"]);
        if (!RESEARCH_INSPECTIONS.includes(source["inspection"] as ResearchInspection)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
        const locator = optionalText(source["locator"], L.locator);
        return { title: text(source["title"], L.sourceTitle), ref: text(source["ref"], L.sourceRef),
          ...(locator === undefined ? {} : { locator }), inspection: source["inspection"] as ResearchInspection };
      });
      // A source's statement, or a contradiction between sources, rests on a source that was actually read.
      if ((standing === "source" || standing === "contradiction") && !sources.some(({ inspection }) => inspection === "read")) {
        throw new ResearchRunError("RESEARCH_SOURCE_NOT_READ");
      }
      const limitations = optionalText(input["limitations"], L.limitations);
      const questions = input["questions"] === undefined ? undefined : questionIds(input["questions"]);
      const basedOn = input["basedOn"] === undefined ? undefined : steps(input["basedOn"]);
      if (input["confidence"] !== undefined && !RESEARCH_CONFIDENCE.includes(input["confidence"] as ResearchConfidence)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      return { kind: "finding", claim: text(input["claim"], L.claim), standing, sources,
        ...(limitations === undefined ? {} : { limitations }), ...(questions === undefined || questions.length === 0 ? {} : { questions }),
        ...(basedOn === undefined || basedOn.length === 0 ? {} : { basedOn }),
        ...(input["confidence"] === undefined ? {} : { confidence: input["confidence"] as ResearchConfidence }) };
    }
    case "question": {
      only(input, ["kind", "id", "text", "status", "findings"]);
      if (typeof input["id"] !== "string" || !QUESTION_ID.test(input["id"])) throw new ResearchRunError("RESEARCH_QUESTION_ID_INVALID");
      if (!RESEARCH_QUESTION_STATUSES.includes(input["status"] as ResearchQuestionStatus)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const findings = input["findings"] === undefined ? undefined : steps(input["findings"]);
      return { kind: "question", id: input["id"], text: text(input["text"], L.questionText), status: input["status"] as ResearchQuestionStatus,
        ...(findings === undefined || findings.length === 0 ? {} : { findings }) };
    }
    case "note": {
      only(input, ["kind", "noteKind", "text", "basedOn"]);
      if (!RESEARCH_NOTE_KINDS.includes(input["noteKind"] as ResearchNoteKind)) throw new ResearchRunError("RESEARCH_STEP_INVALID");
      const basedOn = input["basedOn"] === undefined ? undefined : steps(input["basedOn"]);
      return { kind: "note", noteKind: input["noteKind"] as ResearchNoteKind, text: text(input["text"], L.noteText),
        ...(basedOn === undefined || basedOn.length === 0 ? {} : { basedOn }) };
    }
    default:
      throw new ResearchRunError("RESEARCH_STEP_KIND_INVALID");
  }
}

/** Running time so far: what was banked plus the current running stretch. */
export function researchElapsedMs(state: ResearchRunState, now: string): number {
  return state.activeMs + (state.activeSince === undefined ? 0 : Math.max(0, Date.parse(now) - Date.parse(state.activeSince)));
}

/** The time limit, when a running run that is not finishing has reached it. */
export function researchTimeLimitReached(state: ResearchRunState, now: string): boolean {
  return state.status === "running" && !state.finishRequested && researchElapsedMs(state, now) >= state.maxMinutes * 60_000;
}

/** The run's first event, recorded when its Task first runs. */
export function startResearchRun(input: {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly specification: ResearchSpecification;
  readonly actor: ResearchActor;
  readonly at: string;
}): ResearchRunTransition {
  const spec = input.specification;
  const state: ResearchRunState = {
    aggregateId: input.aggregateId, tenantId: input.tenantId, projectId: input.projectId, taskId: input.taskId, version: 1,
    method: spec.method, objective: spec.objective, maxMinutes: spec.maxMinutes, maxAttempts: spec.maxAttempts,
    status: "running", finishRequested: false, startedAt: input.at, activeMs: 0, activeSince: input.at,
    briefVersion: 0, series: 0, attempts: 0, open: [], results: { valid: 0, ineligible: 0, improved: 0 }, findings: 0,
    sources: { read: 0, snippet: 0, failed: 0 }, questions: [],
  };
  return transition("started", 0, { step: 1, at: input.at, by: input.actor, kind: "control", action: "started",
    maxMinutes: spec.maxMinutes, maxAttempts: spec.maxAttempts }, state);
}

/**
 * Appends one step by the run's owner. A step that would start an attempt past a limit is refused
 * with the limit to pause at; once paused or stopped, the run takes no steps.
 */
export function recordResearchStep(current: ResearchRunState, input: {
  readonly step: ResearchStepInput;
  readonly actor: ResearchActor;
  readonly at: string;
}): ResearchRunTransition {
  if (current.status === "stopped") throw new ResearchRunError("RESEARCH_RUN_STOPPED");
  if (current.status === "paused") throw new ResearchRunError("RESEARCH_RUN_PAUSED");
  if (current.version >= RESEARCH_RUN_LIMITS.steps) throw new ResearchRunError("RESEARCH_JOURNAL_FULL");
  const step = input.step;
  const number = current.version + 1;
  const base = { step: number, at: input.at, by: input.actor };
  const experiments = current.method !== "sources";
  const after = (entry: ResearchJournalEntry, next: Partial<ResearchRunState>): ResearchRunTransition =>
    transition("stepRecorded", current.version, entry, { ...current, ...next, version: number,
      latest: { step: number, kind: entry.kind, summary: researchStepSummary(entry, current), at: input.at } });
  const references = (list: readonly number[] | undefined) => {
    if (list?.some((reference) => reference >= number)) throw new ResearchRunError("RESEARCH_STEP_REFERENCE_UNKNOWN");
  };
  switch (step.kind) {
    case "brief": {
      const entry = { ...base, ...step, version: current.briefVersion + 1 };
      return after(entry, { briefVersion: entry.version, brief: { question: clip(step.question, RESEARCH_RUN_LIMITS.question), successCriteria: step.successCriteria } });
    }
    case "evaluator": {
      if (!experiments) throw new ResearchRunError("RESEARCH_METHOD_MISMATCH");
      const series = current.series + 1;
      const entry = { ...base, ...step, series };
      // A new evaluator starts a new comparison series: earlier results stay in the journal but are not ranked against it.
      const { baseline: _baseline, best: _best, ...rest } = current;
      return transition("stepRecorded", current.version, entry, { ...rest, version: number, series,
        evaluator: { step: number, metric: step.metric, direction: step.direction, ...(step.units === undefined ? {} : { units: step.units }),
          evaluatorVersion: step.evaluatorVersion, attemptMinutes: step.attemptMinutes, repeats: step.repeats, tolerance: step.tolerance },
        latest: { step: number, kind: "evaluator", summary: researchStepSummary(entry, current), at: input.at } });
    }
    case "attempt": {
      if (!experiments) throw new ResearchRunError("RESEARCH_METHOD_MISMATCH");
      if (current.finishRequested) throw new ResearchRunError("RESEARCH_FINISH_REQUESTED");
      if (current.evaluator === undefined) throw new ResearchRunError("RESEARCH_EVALUATOR_REQUIRED");
      if (step.role === "candidate" && current.baseline === undefined) throw new ResearchRunError("RESEARCH_BASELINE_REQUIRED");
      references(step.parent === undefined ? undefined : [step.parent]);
      if (current.attempts >= current.maxAttempts) throw new ResearchRunError("RESEARCH_ATTEMPT_LIMIT_REACHED", "attemptLimit");
      if (researchTimeLimitReached(current, input.at)) throw new ResearchRunError("RESEARCH_TIME_LIMIT_REACHED", "timeLimit");
      if (current.open.length >= RESEARCH_RUN_LIMITS.openAttempts) throw new ResearchRunError("RESEARCH_OPEN_ATTEMPTS_LIMIT");
      const entry = { ...base, ...step, series: current.series };
      return after(entry, { attempts: current.attempts + 1,
        open: [...current.open, { step: number, role: step.role, series: current.series, hypothesis: clip(step.hypothesis, RESEARCH_RUN_LIMITS.summary),
          ...(step.revision === undefined ? {} : { revision: step.revision }), at: input.at }] });
    }
    case "result": {
      const attempt = current.open.find(({ step: open }) => open === step.attempt);
      if (attempt === undefined) throw new ResearchRunError("RESEARCH_ATTEMPT_NOT_OPEN");
      const elapsedMs = Math.max(0, Date.parse(input.at) - Date.parse(attempt.at));
      const evaluator = current.evaluator;
      const ineligible: ResearchIneligibility | undefined = step.outcome !== "valid" ? "outcome"
        : attempt.series !== current.series || evaluator === undefined ? "series"
          : step.values!.length !== evaluator.repeats ? "repeats"
            : elapsedMs > evaluator.attemptMinutes * 60_000 ? "overtime" : undefined;
      const value = step.values === undefined || step.values.length === 0 ? undefined : step.values.reduce((sum, item) => sum + item, 0) / step.values.length;
      let comparison: ResearchComparison = "ineligible";
      let baseline = current.baseline, best = current.best;
      if (ineligible === undefined && value !== undefined && evaluator !== undefined) {
        const measured: ResearchMeasured = { attempt: attempt.step, result: number, value, hypothesis: attempt.hypothesis,
          ...(attempt.revision === undefined ? {} : { revision: attempt.revision }) };
        if (attempt.role === "baseline") {
          // The best is the baseline until a candidate beats it by more than the tolerance.
          comparison = "baseline";
          baseline = measured;
          best ??= measured;
        } else {
          const better = best === undefined ||
            (evaluator.direction === "higher" ? value > best.value + evaluator.tolerance : value < best.value - evaluator.tolerance);
          comparison = better ? "improved" : "notImproved";
          if (better) best = measured;
        }
      }
      const entry = { ...base, ...step, series: attempt.series, role: attempt.role, elapsedMs,
        ...(value === undefined ? {} : { value }), comparison, ...(ineligible === undefined ? {} : { ineligible }) };
      const next: Partial<ResearchRunState> = { open: current.open.filter(({ step: open }) => open !== attempt.step),
        results: { valid: current.results.valid + (ineligible === undefined ? 1 : 0), ineligible: current.results.ineligible + (ineligible === undefined ? 0 : 1),
          improved: current.results.improved + (comparison === "improved" ? 1 : 0) } };
      const { baseline: _baseline, best: _best, ...rest } = current;
      return transition("stepRecorded", current.version, entry, { ...rest, ...next, version: number,
        ...(baseline === undefined ? {} : { baseline }), ...(best === undefined ? {} : { best }),
        latest: { step: number, kind: "result", summary: researchStepSummary(entry, current), at: input.at } });
    }
    case "finding": {
      references(step.basedOn);
      if (step.questions?.some((id) => !current.questions.some((question) => question.id === id))) throw new ResearchRunError("RESEARCH_QUESTION_UNKNOWN");
      const entry = { ...base, ...step };
      const count = (inspection: ResearchInspection) => step.sources.filter((source) => source.inspection === inspection).length;
      return after(entry, { findings: current.findings + 1,
        sources: { read: current.sources.read + count("read"), snippet: current.sources.snippet + count("snippet"), failed: current.sources.failed + count("failed") },
        latestFinding: { step: number, claim: clip(step.claim, RESEARCH_RUN_LIMITS.summary), standing: step.standing,
          sources: step.sources.filter(({ inspection }) => inspection === "read").length } });
    }
    case "question": {
      references(step.findings);
      const known = current.questions.some(({ id }) => id === step.id);
      if (!known && current.questions.length >= RESEARCH_RUN_LIMITS.questions) throw new ResearchRunError("RESEARCH_QUESTION_LIMIT");
      const question = { id: step.id, text: step.text, status: step.status };
      return after({ ...base, ...step }, { questions: known ? current.questions.map((item) => item.id === step.id ? question : item) : [...current.questions, question] });
    }
    case "note":
      references(step.basedOn);
      return after({ ...base, ...step }, {});
  }
}

/** Pauses a running run, for the human or at a limit; its running time is banked. */
export function pauseResearchRun(current: ResearchRunState, input: { readonly reason: ResearchPauseReason; readonly actor: ResearchActor; readonly at: string }): ResearchRunTransition {
  if (current.status !== "running") throw new ResearchRunError("RESEARCH_RUN_NOT_RUNNING");
  const { activeSince: _since, ...rest } = current;
  return control("paused", current, { reason: input.reason }, input, { ...rest, status: "paused", pauseReason: input.reason,
    activeMs: researchElapsedMs(current, input.at) });
}

/** Resumes a paused run, optionally with new limits; a run paused at a limit needs that limit raised. */
export function resumeResearchRun(current: ResearchRunState, input: {
  readonly maxMinutes?: number;
  readonly maxAttempts?: number;
  readonly actor: ResearchActor;
  readonly at: string;
}): ResearchRunTransition {
  if (current.status !== "paused") throw new ResearchRunError("RESEARCH_RUN_NOT_PAUSED");
  const maxMinutes = input.maxMinutes ?? current.maxMinutes, maxAttempts = input.maxAttempts ?? current.maxAttempts;
  if (!Number.isSafeInteger(maxMinutes) || maxMinutes < RESEARCH_RUN_LIMITS.minutesMin || maxMinutes > RESEARCH_RUN_LIMITS.minutesMax ||
    !Number.isSafeInteger(maxAttempts) || maxAttempts < RESEARCH_RUN_LIMITS.attemptsMin || maxAttempts > RESEARCH_RUN_LIMITS.attemptsMax) {
    throw new ResearchRunError("RESEARCH_LIMITS_INVALID");
  }
  // No hidden reset: resuming continues with what remains, so a spent limit must be raised first.
  if (maxMinutes * 60_000 <= current.activeMs || maxAttempts < current.attempts ||
    (current.pauseReason === "attemptLimit" && maxAttempts <= current.attempts)) throw new ResearchRunError("RESEARCH_LIMIT_STILL_REACHED");
  const { pauseReason: _reason, ...rest } = current;
  return control("resumed", current, { maxMinutes, maxAttempts }, input, { ...rest, status: "running", maxMinutes, maxAttempts, activeSince: input.at });
}

/** The human asks the owner to wrap up: no new attempts, submit current findings. Limits no longer pause it. */
export function requestResearchFinish(current: ResearchRunState, input: { readonly actor: ResearchActor; readonly at: string }): ResearchRunTransition {
  if (current.status === "stopped") throw new ResearchRunError("RESEARCH_RUN_STOPPED");
  if (current.finishRequested) throw new ResearchRunError("RESEARCH_FINISH_ALREADY_REQUESTED");
  const { pauseReason: _reason, ...rest } = current;
  return control("finishRequested", current, {}, input, { ...rest, status: "running", finishRequested: true,
    activeSince: current.activeSince ?? input.at });
}

/** Stops the run for good; its journal and candidates stay. */
export function stopResearchRun(current: ResearchRunState, input: { readonly actor: ResearchActor; readonly at: string }): ResearchRunTransition {
  if (current.status === "stopped") throw new ResearchRunError("RESEARCH_RUN_STOPPED");
  const { activeSince: _since, pauseReason: _reason, ...rest } = current;
  return control("stopped", current, {}, input, { ...rest, status: "stopped", activeMs: researchElapsedMs(current, input.at) });
}

/** Rebuilds a run from its events, each of which carries the full summary. */
export function replayResearchRun(events: readonly { readonly schema: string; readonly payload: unknown }[]): ResearchRunState {
  if (events.length === 0) throw new ResearchRunError("RESEARCH_RUN_NOT_FOUND");
  let state: ResearchRunState | undefined;
  for (const event of events) {
    const payload = event.payload as { readonly action?: unknown; readonly state?: ResearchRunState; readonly entry?: ResearchJournalEntry } | undefined;
    if (event.schema !== RESEARCH_RUN_EVENT_SCHEMA || payload?.state === undefined || payload.entry === undefined ||
      payload.entry.step !== payload.state.version || (state !== undefined && payload.state.version !== state.version + 1)) {
      throw new ResearchRunError("RESEARCH_RUN_EVENT_INVALID");
    }
    state = payload.state;
  }
  return state!;
}

/** The journal entry an event carries. */
export function researchJournalEntry(event: { readonly schema: string; readonly payload: unknown }): ResearchJournalEntry {
  const entry = (event.payload as { readonly entry?: ResearchJournalEntry } | undefined)?.entry;
  if (event.schema !== RESEARCH_RUN_EVENT_SCHEMA || entry === undefined) throw new ResearchRunError("RESEARCH_RUN_EVENT_INVALID");
  return entry;
}

/** The event payload of one transition. */
export function researchRunPayload(value: ResearchRunTransition): JsonObject {
  return { action: value.action, entry: JSON.parse(JSON.stringify(value.entry)) as JsonObject, state: JSON.parse(JSON.stringify(value.state)) as JsonObject };
}

/** A project's runs from the newest event of each aggregate, keyed by Task. */
export function latestResearchRuns(events: readonly { readonly schema: string; readonly aggregate: { readonly type: string }; readonly payload: unknown }[],
  projectId: string): ReadonlyMap<string, ResearchRunState> {
  const latest = new Map<string, ResearchRunState>();
  for (const event of events) {
    if (event.aggregate.type !== RESEARCH_RUN_AGGREGATE_TYPE || event.schema !== RESEARCH_RUN_EVENT_SCHEMA) continue;
    const state = (event.payload as { readonly state?: ResearchRunState } | undefined)?.state;
    if (state?.projectId !== projectId) continue;
    if ((latest.get(state.taskId)?.version ?? 0) < state.version) latest.set(state.taskId, state);
  }
  return latest;
}

/** One short line for a step, shown as the card's current action. Agent text stays untrusted data. */
export function researchStepSummary(entry: ResearchJournalEntry, before?: Pick<ResearchRunState, "evaluator">): string {
  const units = before?.evaluator?.units === undefined ? "" : ` ${before.evaluator.units}`;
  const line = (() => {
    switch (entry.kind) {
      case "control": return entry.action === "started" ? "Started" : entry.action === "paused" ? "Paused" : entry.action === "resumed" ? "Resumed"
        : entry.action === "finishRequested" ? "Asked to finish" : "Stopped";
      case "brief": return `Brief ${entry.version}: ${entry.question}`;
      case "evaluator": return `Evaluator ${entry.series}: ${entry.metric}, ${entry.direction} is better`;
      case "attempt": return `Attempt #${entry.step} (${entry.role}): ${entry.hypothesis}`;
      case "result": return `Result of #${entry.attempt}: ${entry.value === undefined ? entry.outcome : `${formatValue(entry.value)}${units}`} — ${
        entry.comparison === "ineligible" ? `not ranked (${entry.ineligible ?? entry.outcome})` : entry.comparison === "notImproved" ? "no improvement" : entry.comparison}`;
      case "finding": return `Finding: ${entry.claim}`;
      case "question": return `Question ${entry.id}: ${entry.status}`;
      case "note": return `${entry.noteKind[0]!.toUpperCase()}${entry.noteKind.slice(1)}: ${entry.text}`;
    }
  })();
  return clip(line.replace(/\s+/gu, " "), RESEARCH_RUN_LIMITS.summary);
}

/** A metric value as people read it: at most six significant digits, no trailing zeros. */
export function formatValue(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)));
}

/** A control entry and its next summary. */
function control(action: ResearchControlAction, current: ResearchRunState, detail: Partial<Pick<Extract<ResearchJournalEntry, { kind: "control" }>, "reason" | "maxMinutes" | "maxAttempts">>,
  input: { readonly actor: ResearchActor; readonly at: string }, next: ResearchRunState): ResearchRunTransition {
  const step = current.version + 1;
  return transition(action, current.version, { step, at: input.at, by: input.actor, kind: "control", action, ...detail }, { ...next, version: step });
}

/** Builds one transition. */
function transition(action: ResearchRunAction, previousVersion: number, entry: ResearchJournalEntry, state: ResearchRunState): ResearchRunTransition {
  return { type: RESEARCH_RUN_EVENT_SCHEMA, action, previousVersion, entry, state };
}

/** Shortens text to a limit, ending with an ellipsis. */
function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** Requires a plain object. */
function record(value: unknown, code: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ResearchRunError(code);
  return value as Record<string, unknown>;
}

/** Refuses unknown fields. */
function only(value: Record<string, unknown>, keys: readonly string[], code = "RESEARCH_STEP_INVALID"): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new ResearchRunError(code);
}

/** Trimmed, bounded text without control characters other than line breaks and tabs. */
function text(value: unknown, limit: number, code = "RESEARCH_STEP_INVALID"): string {
  if (typeof value !== "string") throw new ResearchRunError(code);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > limit || !TEXT.test(trimmed)) throw new ResearchRunError(code);
  return trimmed;
}

/** Optional text; absent stays absent. */
function optionalText(value: unknown, limit: number): string | undefined {
  return value === undefined ? undefined : text(value, limit);
}

/** A bounded list of texts. */
function texts(value: unknown, minimum: number, maximum: number, limit: number): readonly string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw new ResearchRunError("RESEARCH_STEP_INVALID");
  return value.map((entry) => text(entry, limit));
}

/** A whole number within bounds. */
function integer(value: unknown, minimum: number, maximum: number, code = "RESEARCH_STEP_INVALID"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new ResearchRunError(code);
  return value;
}

/** Measured values: finite numbers, one per declared repeat. */
function numbers(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length > RESEARCH_RUN_LIMITS.repeats) throw new ResearchRunError("RESEARCH_STEP_INVALID");
  return value.map((entry) => {
    if (typeof entry !== "number" || !Number.isFinite(entry)) throw new ResearchRunError("RESEARCH_RESULT_VALUE_INVALID");
    return entry;
  });
}

/** Distinct step numbers an entry builds on. */
function steps(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length > RESEARCH_RUN_LIMITS.links) throw new ResearchRunError("RESEARCH_STEP_INVALID");
  return [...new Set(value.map((entry) => integer(entry, 1, RESEARCH_RUN_LIMITS.steps)))];
}

/** Distinct coverage question ids. */
function questionIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > RESEARCH_RUN_LIMITS.links) throw new ResearchRunError("RESEARCH_STEP_INVALID");
  return [...new Set(value.map((entry) => {
    if (typeof entry !== "string" || !QUESTION_ID.test(entry)) throw new ResearchRunError("RESEARCH_QUESTION_ID_INVALID");
    return entry;
  }))];
}
