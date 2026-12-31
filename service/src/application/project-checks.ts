/**
 * ADR-344/P10CHECKS-01: the human's check list per project, and the check run of each submitted result. A run records its
 * intent before any command and its outcome after. Its small status record is in the project feed, for the Changes card;
 * the commands and their output are a separate record, read on request.
 */
import {
  EMPTY_PROJECT_CHECKS,
  parseProjectCheckSettings,
  projectChecksPassed,
  type ActorRef,
  type CommittedDomainEvent,
  type JsonObject,
  type ProjectCheckResult,
  type ProjectCheckSettings,
  type ProjectCheckStatus,
} from "../domain/index.js";
import type { AppendDomainEventRequest, EventStorePort, ProjectCheckRunnerPort, ProjectGitCheckTree } from "../ports/index.js";

export const PROJECT_CHECK_SETTINGS_EVENT_SCHEMA = "orchestra.project-checks.settings.v1";
export const PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE = "project_check_settings";
export const PROJECT_CHECK_RUN_EVENT_SCHEMA = "orchestra.project-checks.run.v1";
export const PROJECT_CHECK_RUN_AGGREGATE_TYPE = "project_check_run";
const OUTPUT_EVENT_SCHEMA = "orchestra.project-checks.output.v1";
/** ADR-353: a run's output records no feed position, so an archive finds it from its run. */
export const PROJECT_CHECK_OUTPUT_AGGREGATE_TYPE = "project_check_output";
const OUTPUT_AGGREGATE_TYPE = PROJECT_CHECK_OUTPUT_AGGREGATE_TYPE;

/** One check of a run as the Changes card shows it: no command text or output. */
export interface ProjectCheckRunEntry {
  readonly name: string;
  readonly status: ProjectCheckStatus | "pending";
  readonly exitCode?: number;
  readonly durationMs?: number;
}

/** One result's check run, the small record in the project feed. */
export interface ProjectCheckRunRecord {
  readonly version: number;
  readonly runId: string;
  readonly projectId: string;
  readonly candidateId: string;
  readonly workItemId: string;
  readonly commitSha: string;
  /** Absent on historical runs. A run is reusable only with the same commands, timeout and checked source. */
  readonly checkDigest?: string;
  /** Present when the checked tree included other changes from the target. */
  readonly merge?: ProjectGitCheckTree;
  readonly phase: "running" | "completed";
  readonly checks: readonly ProjectCheckRunEntry[];
  readonly passed?: boolean;
  readonly startedAt: string;
  readonly completedAt?: string;
}

/** A run with its commands and output, read on request. */
export interface ProjectCheckRunDetail extends ProjectCheckRunRecord {
  readonly results: readonly ProjectCheckResult[];
}

/** What the checks mean for merging one result now. */
export type ProjectCheckGate =
  /** No checks, they passed, or a failure does not hold the merge. */
  | { readonly status: "pass" }
  /** The checks are running and hold the merge until they end. */
  | { readonly status: "waiting" }
  /** A check failed and the human holds the merge on failure. */
  | { readonly status: "failed"; readonly results: readonly ProjectCheckResult[] };

/** The submitted result a run checks. */
export interface ProjectCheckCandidate {
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly commitSha: string;
  readonly workItemId: string;
}

/** Keep the check list versioned and every result's run recorded; runs execute one result at a time per project in the runner. */
export class ProjectCheckService {
  private readonly runs = new Map<string, { readonly projectId: string; readonly candidateId: string;
    readonly checkDigest: string; readonly done: Promise<void>;
    advisory?: { readonly checkDigest: string; readonly merge: ProjectGitCheckTree | undefined } }>();

  constructor(private readonly dependencies: {
    readonly tenantId: string;
    readonly events: EventStorePort;
    readonly now: () => string;
    readonly createId: () => string;
    readonly digest: (input: string) => string;
    /** Absent where this runtime cannot run commands; a run then records that its checks could not run. */
    readonly runner?: ProjectCheckRunnerPort;
    readonly candidate: (projectId: string, candidateId: string) => Promise<ProjectCheckCandidate | undefined>;
    /** A run ended; a result its checks were holding can settle now. */
    readonly settled?: (projectId: string, workItemId: string) => void;
  }) {}

  /** The project's checks with the record version a change must name. */
  async settings(projectId: string): Promise<{ readonly version: number; readonly settings: ProjectCheckSettings }> {
    const [latest] = await this.dependencies.events.loadAggregate({ tenantId: this.dependencies.tenantId,
      aggregateType: PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, aggregateId: this.settingsKey(projectId), limit: 1 });
    if (latest === undefined) return { version: 0, settings: EMPTY_PROJECT_CHECKS };
    return { version: latest.aggregate.sequence, settings: parseProjectCheckSettings(latest.payload["settings"]) };
  }

  /** Replace the project's checks under the version fence; only a human command reaches this. */
  async update(projectId: string, command: { readonly actor: ActorRef; readonly correlationId: string; readonly idempotencyKey: string;
    readonly expectedVersion: number; readonly settings: unknown }): Promise<{ readonly version: number; readonly settings: ProjectCheckSettings }> {
    const settings = parseProjectCheckSettings(command.settings);
    const result = await this.dependencies.events.append({
      idempotencyKey: command.idempotencyKey, expectedVersion: command.expectedVersion,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify([projectId, command.expectedVersion, settings])),
      event: { id: this.dependencies.createId(), schema: PROJECT_CHECK_SETTINGS_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, aggregateId: this.settingsKey(projectId), projectId,
        occurredAt: this.dependencies.now(), actor: command.actor, correlationId: command.correlationId,
        classification: ["internal"], payload: { settings } as unknown as JsonObject },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") throw failure("PROJECT_CHECKS_CHANGED", 409);
    return this.settings(projectId);
  }

  /**
   * Whether a result may merge now, starting its run when it has none. `rerun` (the Agent accepting the result again)
   * runs failed checks once more. A run interrupted by a restart starts again.
   */
  async gate(projectId: string, candidateId: string, options: {
    readonly rerun: boolean;
    /** Lazily select the tree, so projects with no checks never pay for a preview. */
    readonly preview?: () => Promise<ProjectGitCheckTree | "candidate" | "skip">;
  }): Promise<ProjectCheckGate> {
    const { settings } = await this.settings(projectId);
    if (settings.commands.length === 0) return { status: "pass" };
    const preview = await options.preview?.();
    if (preview === "skip") return { status: "pass" };
    const merge = typeof preview === "object" ? preview : undefined;
    const checkDigest = this.checkDigest(settings, merge);
    const key = this.runKey(projectId, candidateId);
    const record = await this.load(key);
    const running = this.runs.get(key);
    if (running !== undefined) {
      // Only held checks can delay settlement. If the target moves while advisory checks run,
      // keep the latest requested tree for a serial follow-up, even if the Task closes first.
      if (!settings.holdMerge && running.checkDigest !== checkDigest) {
        running.advisory = { checkDigest, merge };
      } else delete running.advisory;
      return settings.holdMerge ? { status: "waiting" } : { status: "pass" };
    }
    if (record?.phase === "completed" && record.checkDigest === checkDigest && (record.passed === true || !options.rerun)) {
      if (record.passed === true || !settings.holdMerge) return { status: "pass" };
      return { status: "failed", results: (await this.detail(projectId, candidateId))?.results ?? [] };
    }
    await this.start(projectId, candidateId, settings, record, checkDigest, merge);
    return settings.holdMerge ? { status: "waiting" } : { status: "pass" };
  }

  /** The result's latest run, without its output. */
  async read(projectId: string, candidateId: string): Promise<ProjectCheckRunRecord | undefined> {
    return this.load(this.runKey(projectId, candidateId));
  }

  /** The result's latest run with its commands and output. */
  async detail(projectId: string, candidateId: string): Promise<ProjectCheckRunDetail | undefined> {
    const record = await this.read(projectId, candidateId);
    if (record === undefined) return undefined;
    const [output] = await this.dependencies.events.loadAggregate({ tenantId: this.dependencies.tenantId,
      aggregateType: OUTPUT_AGGREGATE_TYPE, aggregateId: this.outputKey(record.runId), limit: 1 });
    const results = output?.payload["results"] as unknown as readonly ProjectCheckResult[] | undefined;
    return { ...record, results: record.phase === "completed" && Array.isArray(results) ? results
      : record.checks.map(({ name }) => ({ name, command: "", status: "skipped" as const })) };
  }

  /** Results of the project whose checks run in this process now; their recorded intent is not an interruption. */
  running(projectId: string): ReadonlySet<string> {
    return new Set([...this.runs.values()].filter(run => run.projectId === projectId).map(run => run.candidateId));
  }

  /** Wait for the runs in progress, for tests and an orderly stop. */
  async idle(): Promise<void> {
    while (this.runs.size > 0) await Promise.all([...this.runs.values()].map(run => run.done));
  }

  /** Wait up to `timeoutMs` for the result's run in progress to end; true when none is running. */
  async wait(projectId: string, candidateId: string, timeoutMs: number, schedule: (callback: () => void, delayMs: number) => unknown = setTimeout,
    unschedule: (handle: unknown) => void = (handle) => clearTimeout(handle as NodeJS.Timeout)): Promise<boolean> {
    const run = this.runs.get(this.runKey(projectId, candidateId));
    if (run === undefined) return true;
    let timer: unknown;
    const ended = await Promise.race([run.done.then(() => true),
      new Promise<boolean>(resolve => { timer = schedule(() => resolve(false), timeoutMs); })]);
    unschedule(timer);
    return ended;
  }

  /**
   * The candidate ID binds the submitted commit. Every combined head gets a new run, even for a repeated tree.
   * Within that run the runner can reuse deterministic checks only after validating the combined inventory.
   * Only execution inputs identify evidence. Merge policy and engineering preferences can change independently.
   */
  private checkDigest(settings: ProjectCheckSettings, merge: ProjectGitCheckTree | undefined): string {
    return this.dependencies.digest(JSON.stringify([settings.commands, settings.timeoutMinutes,
      merge?.targetRef, merge?.targetCommit, merge?.treeSha]));
  }

  /** Record the intent, then run the checks in the background and record their outcome; concurrent starts share the run. */
  private async start(projectId: string, candidateId: string, settings: ProjectCheckSettings, previous: ProjectCheckRunRecord | undefined,
    checkDigest: string, merge: ProjectGitCheckTree | undefined): Promise<void> {
    const key = this.runKey(projectId, candidateId);
    if (this.runs.has(key)) return;
    const intent = (async () => {
      const candidate = await this.dependencies.candidate(projectId, candidateId);
      if (candidate === undefined) throw failure("PROJECT_CHECKS_RESULT_NOT_FOUND", 404);
      const record: ProjectCheckRunRecord = { version: (previous?.version ?? 0) + 1, runId: "project-check-run:" + this.dependencies.createId(),
        projectId, candidateId, workItemId: candidate.workItemId, commitSha: candidate.commitSha, phase: "running",
        checkDigest, ...(merge === undefined ? {} : { merge }),
        checks: settings.commands.map(({ name }) => ({ name, status: "pending" })), startedAt: this.dependencies.now() };
      await this.save(key, record);
      return { record, candidate };
    })();
    const done = intent.then(async ({ record, candidate }) => {
      const active = this.runs.get(key)!;
      try {
        await this.execute(key, record, candidate, settings);
        if (!active.advisory) return;
        const [current, latest] = await Promise.all([this.settings(projectId), this.load(key)]);
        const next = active.advisory;
        // A preference edit advances the settings version too. Recheck the queued commands and their policy directly.
        if (!next || current.settings.holdMerge || !current.settings.commands.length ||
            next.checkDigest !== this.checkDigest(current.settings, next.merge) ||
            latest?.phase !== "completed" || latest.runId !== record.runId) return;
        this.runs.delete(key);
        await this.start(projectId, candidateId, current.settings, latest, next.checkDigest, next.merge);
      } catch {
        // No new proof was recorded. Settlement must evaluate the latest tree again.
        this.dependencies.settled?.(projectId, record.workItemId);
      } finally {
        if (this.runs.get(key) === active) this.runs.delete(key);
      }
    }, () => { this.runs.delete(key); });
    this.runs.set(key, { projectId, candidateId, checkDigest, done });
    await intent;
  }

  /** Run the commands; a refusal to prepare the folder marks the first check as not run and skips the rest. */
  private async execute(key: string, record: ProjectCheckRunRecord, candidate: ProjectCheckCandidate, settings: ProjectCheckSettings): Promise<void> {
    let results: readonly ProjectCheckResult[];
    try {
      if (this.dependencies.runner === undefined) throw failure("PROJECT_CHECKS_UNAVAILABLE", 503);
      results = await this.dependencies.runner.run({ runId: record.runId, projectId: record.projectId,
        repositoryId: candidate.repositoryId, repositoryGeneration: candidate.repositoryGeneration, candidateId: record.candidateId,
        commitSha: record.commitSha, ...(record.merge === undefined ? {} : { merge: record.merge }),
        commands: settings.commands, timeoutMs: settings.timeoutMinutes * 60_000 });
      if (results.length !== settings.commands.length) throw failure("PROJECT_CHECKS_RESULT_INVALID", 500);
    } catch (error) {
      const reasonCode = typedReason(error);
      results = settings.commands.map(({ name, command }, index) => index === 0 ? { name, command, status: "error" as const, reasonCode }
        : { name, command, status: "skipped" as const });
    }
    try {
      await this.dependencies.events.append({ idempotencyKey: this.outputKey(record.runId), expectedVersion: 0,
        idempotencyFingerprint: this.dependencies.digest(JSON.stringify(results)),
        event: { id: this.dependencies.createId(), schema: OUTPUT_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
          aggregateType: OUTPUT_AGGREGATE_TYPE, aggregateId: this.outputKey(record.runId), occurredAt: this.dependencies.now(),
          actor: { kind: "service", id: "orchestra-sidecar" }, correlationId: record.runId, causationId: record.runId,
          classification: ["internal"], payload: { runId: record.runId, results } as unknown as JsonObject } });
      await this.save(key, { ...record, version: record.version + 1, phase: "completed", passed: projectChecksPassed(results),
        completedAt: this.dependencies.now(), checks: results.map(({ name, status, exitCode, durationMs }) => ({ name, status,
          ...(exitCode === undefined ? {} : { exitCode }), ...(durationMs === undefined ? {} : { durationMs }) })) });
    } catch {
      // The run's intent stays recorded; the next settlement runs the checks again.
      return;
    }
    this.dependencies.settled?.(record.projectId, record.workItemId);
  }

  /** Read the latest run snapshot and require its version to agree with the event envelope. */
  private async load(key: string): Promise<ProjectCheckRunRecord | undefined> {
    const [event] = await this.dependencies.events.loadAggregate({ tenantId: this.dependencies.tenantId,
      aggregateType: PROJECT_CHECK_RUN_AGGREGATE_TYPE, aggregateId: key, limit: 1 });
    if (event === undefined) return undefined;
    const record = event.payload["snapshot"] as unknown as ProjectCheckRunRecord | undefined;
    if (!record || record.version !== event.aggregate.sequence || !["running", "completed"].includes(record.phase)) {
      throw new Error("PROJECT_CHECKS_RECORD_INVALID");
    }
    return record;
  }

  /** Persist a version-fenced intent or outcome in the project feed. */
  private async save(key: string, record: ProjectCheckRunRecord): Promise<void> {
    const result = await this.dependencies.events.append({ expectedVersion: record.version - 1, idempotencyKey: key + ":" + record.version,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify(record)),
      event: { id: this.dependencies.createId(), schema: PROJECT_CHECK_RUN_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: PROJECT_CHECK_RUN_AGGREGATE_TYPE, aggregateId: key, projectId: record.projectId, occurredAt: this.dependencies.now(),
        actor: { kind: "service", id: "orchestra-sidecar" }, correlationId: record.runId, causationId: record.runId,
        classification: ["internal"], payload: { type: PROJECT_CHECK_RUN_EVENT_SCHEMA, snapshot: record } as unknown as JsonObject } });
    if (result.status !== "appended" && result.status !== "deduplicated") throw failure("PROJECT_CHECKS_CONCURRENT_RUN", 409);
  }

  /** ADR-353: the aggregate holding the project's check settings. */
  settingsAggregateId(projectId: string): string { return this.settingsKey(projectId); }
  /** ADR-353: the aggregate holding a run's output, which records no feed position. */
  outputAggregateId(runId: string): string { return this.outputKey(runId); }

  /**
   * ADR-353: checks arrive turned off. From the latest archived settings, the same settings without commands, as the
   * importing human; nothing when no command would run.
   */
  arrivalAppend(projectId: string, latest: CommittedDomainEvent | undefined,
    command: { readonly actor: ActorRef; readonly correlationId: string; readonly idempotencyKey: string }): AppendDomainEventRequest | undefined {
    if (latest === undefined) return undefined;
    const settings = parseProjectCheckSettings(latest.payload["settings"]);
    if (settings.commands.length === 0) return undefined;
    const cleared = parseProjectCheckSettings({ ...settings, commands: [] });
    return {
      idempotencyKey: command.idempotencyKey, expectedVersion: latest.aggregate.sequence,
      idempotencyFingerprint: this.dependencies.digest(JSON.stringify([projectId, latest.aggregate.sequence, cleared])),
      event: { id: this.dependencies.createId(), schema: PROJECT_CHECK_SETTINGS_EVENT_SCHEMA, tenantId: this.dependencies.tenantId,
        aggregateType: PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, aggregateId: this.settingsKey(projectId), projectId,
        occurredAt: this.dependencies.now(), actor: command.actor, correlationId: command.correlationId,
        classification: ["internal"], payload: { settings: cleared } as unknown as JsonObject },
    };
  }

  private settingsKey(projectId: string): string { return "project-checks:" + this.dependencies.digest(projectId); }
  private runKey(projectId: string, candidateId: string): string {
    return "project-check-run:" + this.dependencies.digest(JSON.stringify([projectId, candidateId]));
  }
  private outputKey(runId: string): string { return "project-check-output:" + this.dependencies.digest(runId); }
}

/** A typed code from a refusal; command output, paths and secrets never become a reason. */
function typedReason(error: unknown): string {
  const raw = error && typeof error === "object" && "orchestraReasonCode" in error ? String(error.orchestraReasonCode)
    : error && typeof error === "object" && "code" in error ? String(error.code)
      : error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{2,100}$/u.test(raw) ? raw : "PROJECT_CHECKS_FAILED_TO_RUN";
}

/** A typed refusal carried to the HTTP error envelope. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
