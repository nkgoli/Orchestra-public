/**
 * Persists project designs (ADR-360) with expected revisions and idempotency receipts. The domain validates each document; this service records it and never designs one.
 * ADR-389: subagents save too, and a screen written alone applies to the latest revision unless that screen changed since the writer read it.
 * ADR-487: exact text edits apply to the latest revision wherever their text still matches.
 */
import {
  PROJECT_DESIGN_AGGREGATE_TYPE,
  PROJECT_DESIGN_EVENT_SCHEMA,
  PROJECT_DESIGN_LIMITS,
  ProjectDesignError,
  assertProjectDesignThemesKnown,
  canonicalize,
  editProjectDesignScreen,
  nonIntegerPath,
  parseProjectDesignScreenEdit,
  projectDesignAggregateId,
  projectDesignPayload,
  removeProjectDesign,
  replayProjectDesign,
  saveProjectDesign,
  themeProjectDesign,
  writeProjectDesignScreen,
  type ActorRef,
  type CanonicalValue,
  type CommittedDomainEvent,
  type ProjectDesignActor,
  type ProjectDesignDocument,
  type ProjectDesignScreenEdit,
  type ProjectDesignState,
  type ProjectDesignTransition,
  type TaskWorkReport,
} from "../domain/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort } from "../ports/index.js";
import { hasProjectDesignDocument, projectDesignView } from "./project-design-view.js";

/** A saved screen only supports native design observations. Other evidence needs a separate check. */
export function nativeDesignObservation(check: TaskWorkReport["checks"][number]): boolean {
  return !check.kind && !check.files.length &&
    !/^(?:visual-|creative-(?!art\b)|(?:tool|runtime|provider|blender) availability\b)/iu.test(check.name);
}

export interface ProjectDesignServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  /** The project's current designs, newest first, from its committed events. */
  readonly list: (tenantId: string, projectId: string) => Promise<readonly ProjectDesignState[]>;
}

/** The authenticated actor and project scope of one design command. */
export interface ProjectDesignAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
  /** ADR-389: the agent saving is a subagent working on its Task, so the record says so. */
  readonly subagent?: true;
}

/** ADR-389: how many times a screen write merges again when another save lands between its read and its append. */
const SCREEN_WRITE_ATTEMPTS = 3;

/** One saved revision of a design, as its history lists it. */
export interface ProjectDesignRevision {
  readonly revision: number;
  readonly title: string;
  readonly savedAt: string;
  readonly savedBy: ProjectDesignActor["kind"];
}

/** How many saved revisions a history lists, from how many of the design's newest events. */
const PROJECT_DESIGN_HISTORY = 50;
const PROJECT_DESIGN_HISTORY_EVENTS = 100;

export interface ProjectDesignCommandResult {
  readonly status: "appended" | "deduplicated";
  readonly action: "saved" | "removed";
  readonly state: ProjectDesignState;
}

/** Reads and records one project's designs. */
export class ProjectDesignService {
  readonly #dependencies: ProjectDesignServiceDependencies;

  /** Injects event persistence, authoritative time, event identities, command hashing and the project's design list. */
  constructor(dependencies: ProjectDesignServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The project's current designs, newest first. */
  list(tenantId: string, projectId: string): Promise<readonly ProjectDesignState[]> {
    return this.#dependencies.list(tenantId, projectId);
  }

  /** Return a saved design only for the authenticated writer of its latest revision. */
  async #attemptDesign(tenantId: string, projectId: string, agentId: string, attemptId: string, name: string) {
    const [event] = await this.#dependencies.events.loadAggregate({ tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE,
      aggregateId: projectDesignAggregateId(projectId, name), limit: 1 });
    if (event?.actor.kind !== "agent" || event.actor.id !== agentId || event.actor.agentAttemptId !== attemptId) return;
    const state = replayProjectDesign([event]);
    if (!hasProjectDesignDocument(state) || state.tenantId !== tenantId || state.projectId !== projectId || state.name !== name ||
        state.savedBy.kind !== "subagent" || state.savedBy.id !== agentId) return;
    return projectDesignView(state);
  }

  /** Bind fileless native design observations to the exact saved screens.
   * Prose specifies what to verify. Only an authenticated save supplies proof. */
  async bindAttemptChecks(tenantId: string, projectId: string, agentId: string, report: TaskWorkReport):
    Promise<{ report: TaskWorkReport; gap?: string }> {
    if (report.files.length || report.repositoryChanges) return { report };
    const citation = /\bDesigns\/([a-z0-9][a-z0-9-]{0,39})[^\w/-]{1,12}(?:revision|rev\.?|v)\s*[:#]?\s*([1-9]\d*)\b/iu;
    const checks = report.checks;
    if (!checks.some(check => citation.test(check.details))) {
      // A reused profile may have authored designs in other Tasks. Its ID alone proves nothing here.
      let wroteDesign = false;
      for (const design of await this.list(tenantId, projectId)) {
        if (design.savedBy.kind === "subagent" && design.savedBy.id === agentId &&
            await this.#attemptDesign(tenantId, projectId, agentId, report.attemptId, design.name)) {
          wroteDesign = true;
          break;
        }
      }
      if (!wroteDesign) return { report };
    }
    const cache = new Map<string, { revision: number; screens: string[]; digest: string } | undefined>();
    const digest = this.#dependencies.digest;
    const bound = [...checks];
    const missing: string[] = [];
    for (const [index, check] of checks.entries()) {
      if (check.outcome !== "passed") continue;
      if (!nativeDesignObservation(check)) {
        if (check.required) missing.push(check.name);
        continue;
      }
      const match = citation.exec(check.details);
      const name = match?.[1];
      if (name && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(name) && !cache.has(name)) {
        const view = await this.#attemptDesign(tenantId, projectId, agentId, report.attemptId, name);
        cache.set(name, view?.screens.length && !view.pendingScreens?.length ? { revision: view.revision,
          screens: view.screens.map(screen => screen.id), digest: "sha256:" + digest(canonicalize(view as unknown as CanonicalValue)) } : undefined);
      }
      const saved = name ? cache.get(name) : undefined;
      const words = new Set(check.details.replace(citation, "").match(/[a-zA-Z0-9_-]+/gu));
      if (!saved || saved.revision !== Number(match?.[2]) || !saved.screens.some(id => words.has(id))) {
        if (check.required) missing.push(check.name);
        continue;
      }
      const proof = digest(JSON.stringify([projectId, report.taskId, report.attemptId, index, check.name, check.required,
        check.outcome, digest(check.details), name, saved.revision, saved.screens, saved.digest]));
      bound[index] = { ...check, referenceId: "design:v1:" + name + ":" + saved.revision + ":" + proof };
    }
    if (missing.length || !bound.some(check => check.referenceId.startsWith("design:v1:"))) return { report,
      gap: "Native design evidence is incomplete. " + (missing.length ? "Check " + JSON.stringify(missing.slice(0, 5)) + ". " : "") +
        "Verify the current saved design and complete all screens. For each required native design check include Designs/<name> revision <number>, " +
        "the reviewed screen IDs and findings in details. Use only your current attempt's saved design. " +
        "A saved screen cannot prove tool availability, a browser result or an export. For mixed checks, save a handoff file " +
        "with the design revision, screens and verified findings and cite the tested files in each required check. Repair and resubmit on this same Task." };
    return { report: { ...report, checks: bound } };
  }

  /** A design at its latest revision, or at an earlier one; undefined when it does not exist or is removed. */
  async read(tenantId: string, projectId: string, name: string, revision?: number): Promise<ProjectDesignState | undefined> {
    const request = { tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE, aggregateId: projectDesignAggregateId(projectId, name) };
    if (revision === undefined) {
      const latest = await this.#dependencies.events.loadAggregate({ ...request, limit: 1 });
      const state = latest.length === 0 ? undefined : replayProjectDesign(latest);
      return state?.document === undefined ? undefined : state;
    }
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
    const history = await this.#dependencies.events.loadAggregate({ ...request, afterSequence: revision - 1 });
    const event = history.find((candidate) => (candidate.payload as { readonly state?: ProjectDesignState }).state?.version === revision);
    const state = event === undefined ? undefined : replayProjectDesign([event]);
    return state?.document === undefined ? undefined : state;
  }

  /** The design's saved revisions, newest first, so people can open an earlier one. Removals are skipped; at most 50 are listed. */
  async history(tenantId: string, projectId: string, name: string): Promise<readonly ProjectDesignRevision[]> {
    const events = await this.#dependencies.events.loadAggregate({ tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE,
      aggregateId: projectDesignAggregateId(projectId, name), limit: PROJECT_DESIGN_HISTORY_EVENTS });
    return events.flatMap((event) => {
      const state = replayProjectDesign([event]);
      return state.document === undefined ? []
        : [{ revision: state.version, title: state.document.title, savedAt: state.savedAt, savedBy: state.savedBy.kind }];
    }).sort((a, b) => b.revision - a.revision).slice(0, PROJECT_DESIGN_HISTORY);
  }

  /**
   * ADR-360 step 4: the design's recorded states, its removals too, in revision order, so a phase
   * review shows it as it stood when the phase was submitted. Only the newest 100 are read.
   */
  async states(tenantId: string, projectId: string, name: string): Promise<readonly ProjectDesignState[]> {
    const events = await this.#dependencies.events.loadAggregate({ tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE,
      aggregateId: projectDesignAggregateId(projectId, name), limit: PROJECT_DESIGN_HISTORY_EVENTS });
    return events.map((event) => replayProjectDesign([event])).sort((a, b) => a.version - b.version);
  }

  /** Creates a design (expected revision 0, also for a removed one) or replaces it as its next revision. */
  async save(command: { readonly name: string; readonly expectedRevision: number; readonly document: ProjectDesignDocument; readonly idempotencyKey: string },
    authority: ProjectDesignAuthority): Promise<ProjectDesignCommandResult> {
    return this.#mutate("save", command.name, command, authority, async (current, actor, at) => {
      if ((current?.document === undefined) && (await this.list(authority.tenantId, authority.projectId)).length >= PROJECT_DESIGN_LIMITS.designs) {
        throw new ProjectDesignError("DESIGN_LIMIT_REACHED");
      }
      // ADR-484: a theme the design newly names is one the catalog lists.
      assertProjectDesignThemesKnown(command.document, current?.document);
      return saveProjectDesign(current, { aggregateId: projectDesignAggregateId(authority.projectId, command.name), tenantId: authority.tenantId,
        projectId: authority.projectId, name: command.name, document: command.document, actor, at });
    });
  }

  /**
   * ADR-484: applies a catalog theme to an existing design (its tokens become the theme's and it records the theme), replaces the
   * themes suggested for it, or both, as its next revision at the expected revision; the screens and everything else stay.
   */
  async writeTheme(command: { readonly name: string; readonly expectedRevision: number; readonly theme?: string;
    readonly suggestions?: readonly { readonly theme: string; readonly reason: string }[]; readonly idempotencyKey: string },
  authority: ProjectDesignAuthority): Promise<ProjectDesignCommandResult> {
    return this.#mutate("writeTheme", command.name, command, authority, async (current, actor, at) => {
      if (current?.document === undefined) throw new ProjectDesignError("DESIGN_NOT_FOUND");
      const document = themeProjectDesign(current.document, { ...(command.theme === undefined ? {} : { theme: command.theme }),
        ...(command.suggestions === undefined ? {} : { suggestions: command.suggestions }) });
      assertProjectDesignThemesKnown(document, current.document);
      return saveProjectDesign(current, { aggregateId: projectDesignAggregateId(authority.projectId, command.name), tenantId: authority.tenantId,
        projectId: authority.projectId, name: command.name, document, actor, at });
    });
  }

  /** Removes a design at its expected revision. */
  async remove(command: { readonly name: string; readonly expectedRevision: number; readonly idempotencyKey: string },
    authority: ProjectDesignAuthority): Promise<ProjectDesignCommandResult> {
    return this.#mutate("remove", command.name, command, authority, async (current, actor, at) => removeProjectDesign(current, { actor, at }));
  }

  /**
   * ADR-389: writes one screen into the design's latest revision, replacing the screen with its id or
   * adding it at the end. Writers of different screens never refuse each other: a save that lands
   * between this read and its append is merged again. It is refused only when this same screen changed
   * after `baseRevision`, the revision the writer read, or when the design does not exist. ADR-404: an
   * HTML design's stylesheet (`css`) is written the same way, alone or with the screen.
   */
  async saveScreen(command: { readonly name: string; readonly baseRevision: number; readonly screen?: unknown; readonly css?: unknown; readonly idempotencyKey: string },
    authority: ProjectDesignAuthority): Promise<ProjectDesignCommandResult> {
    if (!Number.isSafeInteger(command.baseRevision) || command.baseRevision < 1) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#mutate("saveScreen", command.name, command, authority, async (current, actor, at) => {
          if (current?.document === undefined) throw new ProjectDesignError("DESIGN_NOT_FOUND");
          if (command.baseRevision > current.version) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
          const base = command.baseRevision === current.version ? current
            : await this.read(authority.tenantId, authority.projectId, command.name, command.baseRevision);
          if (base?.document === undefined) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
          return saveProjectDesign(current, { aggregateId: projectDesignAggregateId(authority.projectId, command.name), tenantId: authority.tenantId,
            projectId: authority.projectId, name: command.name, document: writeProjectDesignScreen(current.document, base.document, command.screen, command.css), actor, at });
        }, "latest");
      } catch (error) {
        // Another writer's save landed after this read; the screen is merged into it again.
        if (error instanceof ProjectDesignError && error.code === "DESIGN_REVISION_CONFLICT" && attempt < SCREEN_WRITE_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  /**
   * ADR-487: exact text edits to an HTML design's screen and stylesheet, and (ADR-488) pictures for the screen's slots, applied to
   * the latest revision. The edits' own text is their fence, so the writer names no revision: text someone else changed no longer
   * matches and is refused, and a save that lands between this read and its append is edited again, as a screen write is merged.
   * Shared token and batch edits instead require the exact revision and never rebase over a concurrent change.
   */
  async editScreen(command: { readonly name: string; readonly screen?: unknown; readonly edits?: unknown; readonly cssEdits?: unknown;
    readonly pictures?: unknown; readonly screens?: unknown; readonly tokens?: unknown; readonly expectedRevision?: unknown;
    readonly idempotencyKey: string }, authority: ProjectDesignAuthority): Promise<ProjectDesignCommandResult & { readonly edit: ProjectDesignScreenEdit }> {
    const { expectedRevision } = command;
    const exact = command.screens !== undefined || command.tokens !== undefined || expectedRevision !== undefined;
    if (exact && (authority.subagent || authority.actor.kind !== "agent")) throw new ProjectDesignError("DESIGN_ACTOR_INVALID");
    if (exact && (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      throw new ProjectDesignError("DESIGN_REVISION_INVALID");
    }
    const edit = parseProjectDesignScreenEdit(command);
    // The receipt's fingerprint covers the edit as read, so a replay with the same key and changes returns the recorded result.
    const recorded = { name: command.name, ...edit, ...(typeof expectedRevision === "number" ? { expectedRevision } : {}), idempotencyKey: command.idempotencyKey };
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await this.#mutate("editScreen", command.name, recorded, authority,
          async (current, actor, at) => {
            if (current?.document === undefined) throw new ProjectDesignError("DESIGN_NOT_FOUND");
            return saveProjectDesign(current, { aggregateId: projectDesignAggregateId(authority.projectId, command.name), tenantId: authority.tenantId,
              projectId: authority.projectId, name: command.name, document: editProjectDesignScreen(current.document, edit), actor, at });
          }, exact ? "expected" : "latest");
        return { ...result, edit };
      } catch (error) {
        // Only an unfenced single-screen edit can apply to a newer revision where its exact text still matches.
        if (!exact && error instanceof ProjectDesignError && error.code === "DESIGN_REVISION_CONFLICT" && attempt < SCREEN_WRITE_ATTEMPTS) continue;
        throw error;
      }
    }
  }

  /**
   * Replays an exact committed command, requires the expected revision (or, for a screen write or edit, the
   * latest one), then appends the domain's transition.
   */
  async #mutate(kind: "save" | "remove" | "saveScreen" | "editScreen" | "writeTheme", name: string, command: { readonly expectedRevision?: number; readonly idempotencyKey: string },
    authority: ProjectDesignAuthority,
    apply: (current: ProjectDesignState | undefined, actor: ProjectDesignActor, at: string) => Promise<ProjectDesignTransition>,
    revisionFence: "expected" | "latest" = "expected"): Promise<ProjectDesignCommandResult> {
    const actor = designActor(authority);
    const aggregateId = projectDesignAggregateId(authority.projectId, name);
    // P10DESIGN-08: no design property takes a fraction, and the fingerprint takes whole numbers only, so one is refused first, by where it is.
    const fraction = nonIntegerPath(command);
    if (fraction !== undefined) {
      throw fraction.startsWith("document.") || fraction.startsWith("screen.")
        ? new ProjectDesignError("DESIGN_PROP_INVALID", `${fraction.replace(/^document\./u, "")}: a whole number`)
        : new ProjectDesignError("DESIGN_REVISION_INVALID");
    }
    const idempotencyFingerprint = this.#dependencies.digest(canonicalize(JSON.parse(JSON.stringify([kind, authority.projectId, command])) as CanonicalValue));
    const receipt = await this.#dependencies.events.readIdempotencyReceipt({ tenantId: authority.tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE,
      aggregateId, idempotencyKey: command.idempotencyKey, idempotencyFingerprint });
    if (receipt.status === "idempotencyConflict") throw new ProjectDesignError("DESIGN_IDEMPOTENCY_CONFLICT");
    if (receipt.status === "deduplicated") return committed(receipt.event);
    const history = await this.#dependencies.events.loadAggregate({ tenantId: authority.tenantId, aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE, aggregateId, limit: 1 });
    const current = history.length === 0 ? undefined : replayProjectDesign(history);
    // Only an existing design is removed or themed; a removed one counts as absent, and expected revision 0 makes it again.
    if ((kind === "remove" || kind === "writeTheme") && current?.document === undefined) throw new ProjectDesignError("DESIGN_NOT_FOUND");
    const revision = current?.document === undefined ? 0 : current.version;
    if (revisionFence === "expected" && (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision !== revision)) {
      throw new ProjectDesignError("DESIGN_REVISION_CONFLICT");
    }
    const at = this.#dependencies.clock.now();
    const transition = await apply(current, actor, at);
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey, idempotencyFingerprint, expectedVersion: transition.previousVersion,
      event: { id: this.#dependencies.eventIds.nextId(), schema: PROJECT_DESIGN_EVENT_SCHEMA, tenantId: authority.tenantId,
        aggregateType: PROJECT_DESIGN_AGGREGATE_TYPE, aggregateId, projectId: authority.projectId, occurredAt: at, actor: authority.actor,
        correlationId: authority.correlationId, classification: authority.classification, payload: projectDesignPayload(transition) },
    });
    if (append.status === "versionConflict") throw new ProjectDesignError("DESIGN_REVISION_CONFLICT");
    if (append.status === "idempotencyConflict") throw new ProjectDesignError("DESIGN_IDEMPOTENCY_CONFLICT");
    return append.status === "appended" ? { status: "appended", action: transition.action, state: transition.state } : committed(append.event);
  }
}

/** Maps the authenticated actor to the parties that design: the human, the Agent and (ADR-389) a subagent on its Task. */
function designActor(authority: ProjectDesignAuthority): ProjectDesignActor {
  const { actor } = authority;
  if (actor.kind === "agent") return { kind: authority.subagent === true ? "subagent" : "agent", id: actor.id };
  if (actor.kind === "human" || actor.kind === "user") return { kind: "human", id: actor.id };
  throw new ProjectDesignError("DESIGN_ACTOR_INVALID");
}

/** The exact result of an already committed command. */
function committed(event: CommittedDomainEvent): ProjectDesignCommandResult {
  const action = (event.payload as { readonly action?: unknown }).action === "removed" ? "removed" : "saved";
  return { status: "deduplicated", action, state: replayProjectDesign([event]) };
}
