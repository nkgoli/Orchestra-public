/** Retain bounded project presentation preferences; explicit Resume acknowledgements live only in the current presentation and never grant execution authority. */

import type { ProjectWorkspaceTeam } from "../core/project-registry.js";
import { sidebarPresentation, type WorkspacePresentationSnapshot } from "./workspace-presentation.js";
import type { ChannelSelection } from "./FactoryWorkspaceShared.js";
import { sanitizeChatScrollPositions, type ChatScrollPosition } from "./chat-scroll-position.js";
import {
  DEFAULT_CANVAS_WIDTH,
  MAX_CANVAS_WIDTH,
  MIN_CANVAS_WIDTH,
} from "./workspace-pane-layout.js";

const SCHEMA_VERSION = 1;
const STORAGE_KEY = "orchestra.project-resume.v1";
const MAX_PROJECTS = 12;
const MAX_SERIALIZED_BYTES = 32 * 1024;
const presentationResumes = new WeakMap<ProjectResumeStorage, { serviceInstanceId?: string; projectIds: readonly string[] }>();

export interface ProjectResumeStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

export interface ResumeProject {
  readonly id: string;
  readonly revision: number;
  readonly team: ProjectWorkspaceTeam;
}

interface PersistedPresentation {
  readonly sidebarTab?: "chat" | "code";
  readonly expandedProjectDirectories?: readonly string[];
  readonly selectedProjectFile?: string;
  readonly projectId: string;
  readonly authorizationGeneration: string;
  readonly projectRevision: number;
  readonly screen: "setup" | "workspace";
  readonly workspaceLaunched: boolean;
  readonly activeChannel: ChannelSelection;
  readonly activeViewFilter: "committed" | "allActivity";
  readonly minimizedConversations: Readonly<Record<string, number>>;
  readonly chatScrollPositions?: Readonly<Record<string, ChatScrollPosition>>;
  readonly canvasWidth: number;
  readonly canvasCollapsed: boolean;
}

interface PersistedResumeState {
  readonly schemaVersion: number;
  readonly selectedProjectId?: string;
  readonly selectedProjectName?: string;
  /**
   * Sidecar instance that scopes the presentation-only per-project acknowledgements.
   * It is never runtime readiness or execution authority by itself.
   */
  readonly resumedServiceInstanceId?: string;
  /**
   * Projects the human explicitly resumed in `resumedServiceInstanceId`.
   * The bounded list is presentation state only; the service remains the
   * authority for whether any runtime or work can actually proceed.
   */
  readonly resumedProjectIds: readonly string[];
  readonly presentations: readonly PersistedPresentation[];
}

/**
 * Durable Tier-B coordinates for UI-105.
 *
 * The service remains authoritative for projects, teams, messages, work, and runtime
 * sessions. The selection and its navigation label can paint the opening frame.
 * A fresh authorized projection validates the coordinates used to open content.
 */
export class ProjectResumeStore {
  readonly #storage: ProjectResumeStorage;
  readonly #resume: { serviceInstanceId?: string; projectIds: readonly string[] };

  /** Share presentation-local Resume acknowledgements among stores using the same storage object. */
  constructor(storage: ProjectResumeStorage) {
    this.#storage = storage;
    this.#resume = presentationResumes.get(storage) ?? { projectIds: [] };
    presentationResumes.set(storage, this.#resume);
  }

  /** Called once at desktop presentation startup, before mounting any project. */
  beginPresentation(): void {
    this.#resume.serviceInstanceId = undefined;
    this.#resume.projectIds = [];
  }

  /** Read the cached selected project coordinate without claiming the project is still authorized or available. */
  selectedProjectId(): string | undefined {
    return this.#read().selectedProjectId;
  }

  /** Recover recent coordinates after a missing selection; callers must verify every candidate against the current registry. */
  projectCandidates(): readonly string[] {
    const current = this.#read();
    let recent: unknown = [];
    try {
      const raw = this.#storage.getItem("orchestra.rail.recentProjectIds");
      if (raw !== null && raw.length <= MAX_SERIALIZED_BYTES) recent = JSON.parse(raw);
    } catch { /* A missing recent-project cache never blocks the registry read. */ }
    return [...new Set([
      ...(current.selectedProjectId === undefined ? [] : [current.selectedProjectId]),
      ...(Array.isArray(recent) ? recent.slice(0, 20).filter(isIdentifier) : []),
      ...current.presentations.map(({ projectId }) => projectId).reverse(),
    ])];
  }

  /** Persist a well-formed selected project coordinate while preserving its saved presentations. */
  selectProject(projectId: string, name?: string): void {
    if (!isIdentifier(projectId)) return;
    const current = this.#read();
    const selectedProjectName = projectLabel(name) ?? (projectId === current.selectedProjectId ? current.selectedProjectName : undefined);
    this.#write({ ...current, selectedProjectId: projectId, selectedProjectName });
  }

  /** Show a remembered display label only alongside its own selected coordinate. */
  projectName(projectId: string): string | undefined {
    const current = this.#read();
    return current.selectedProjectId === projectId ? current.selectedProjectName : undefined;
  }

  /** Clear only the selected coordinate, retaining per-project presentation preferences. */
  clearSelectedProject(): void {
    const current = this.#read();
    this.#write({ ...current, selectedProjectId: undefined, selectedProjectName: undefined });
  }

  /** Require a fresh human acknowledgement for an unknown project or a changed service instance in this presentation. */
  requiresExplicitResume(
    projectId: string,
    serviceInstanceId: string,
  ): boolean {
    if (!isIdentifier(projectId) || !isServiceInstanceId(serviceInstanceId)) {
      return true;
    }
    // ADR-168: every new desktop presentation opens paused, even when its
    // independent main/runtime services survived. Project navigation in this
    // presentation keeps the human's existing Resume acknowledgement.
    return this.#resume.serviceInstanceId !== serviceInstanceId ||
      !this.#resume.projectIds.includes(projectId);
  }

  /** Remember a human Resume acknowledgement in memory, retaining at most twelve projects for the current service instance. */
  markProjectResumed(projectId: string, serviceInstanceId: string): void {
    if (!isIdentifier(projectId) || !isServiceInstanceId(serviceInstanceId)) {
      return;
    }
    const resumedProjectIds = this.#resume.serviceInstanceId === serviceInstanceId
      ? [...this.#resume.projectIds.filter((id) => id !== projectId), projectId]
        .slice(-MAX_PROJECTS)
      : [projectId];
    this.#resume.serviceInstanceId = serviceInstanceId;
    this.#resume.projectIds = resumedProjectIds;
  }

  /** Sanitize and retain the latest twelve project presentations, optionally preserving the selected project during background saves. */
  savePresentation(
    project: ResumeProject,
    authorizationGeneration: string,
    snapshot: WorkspacePresentationSnapshot,
    options: { readonly preserveSelectedProject?: boolean } = {},
  ): void {
    if (
      !isIdentifier(project.id) ||
      !isIdentifier(authorizationGeneration)
    ) {
      return;
    }
    const presentation = sanitizePresentation({
      ...sidebarPresentation({ ...snapshot }),
      projectId: project.id,
      authorizationGeneration,
      projectRevision: project.revision,
      screen: snapshot.screen,
      workspaceLaunched:
        snapshot.workspaceLaunched ?? snapshot.screen === "workspace",
      activeChannel: snapshot.activeChannel,
      activeViewFilter: snapshot.activeViewFilter ?? "committed",
      minimizedConversations: snapshot.minimizedConversations ?? {},
      ...(snapshot.chatScrollPositions === undefined ? {} : { chatScrollPositions: snapshot.chatScrollPositions }),
      canvasWidth: snapshot.canvasWidth ?? DEFAULT_CANVAS_WIDTH,
      canvasCollapsed: snapshot.canvasCollapsed ?? false,
    });
    if (presentation === undefined) return;

    const current = this.#read();
    const presentations = current.presentations
      .filter(({ projectId }) => projectId !== project.id)
      .concat(presentation)
      .slice(-MAX_PROJECTS);
    this.#write({
      ...current,
      ...(options.preserveSelectedProject === true || current.selectedProjectId === project.id ? {}
        : { selectedProjectId: project.id, selectedProjectName: undefined }),
      presentations,
    });
  }

  /** Restore only an exact project revision and authorization generation, rechecking agent and pair coordinates against the current team. */
  restorePresentation(
    project: ResumeProject,
    authorizationGeneration: string,
  ): WorkspacePresentationSnapshot | undefined {
    const current = this.#read();
    const candidate = current.presentations.find(
      ({ projectId }) => projectId === project.id,
    );
    if (
      candidate === undefined ||
      candidate.authorizationGeneration !== authorizationGeneration ||
      candidate.projectRevision !== project.revision
    ) {
      return undefined;
    }
    const activeChannel = authorizedChannel(candidate.activeChannel, project);
    const validConversationKeys = new Set<string>([
      ...(project.team.manager === undefined
        ? []
        : [`agent:${project.team.manager.id}`]),
      ...project.team.consultants.flatMap(({ id }) => [
        `agent:${id}`,
        `pair:${id}`,
      ]),
    ]);
    const minimizedConversations = Object.fromEntries(
      Object.entries(candidate.minimizedConversations).filter(
        ([key, count]) =>
          validConversationKeys.has(key) &&
          Number.isSafeInteger(count) &&
          count >= 0,
      ),
    );
    return {
      ...sidebarPresentation({ ...candidate }),
      screen: candidate.screen,
      workspaceLaunched: candidate.workspaceLaunched,
      activeChannel,
      activeViewFilter: candidate.activeViewFilter,
      // Runtime sessions are reconstructed from the native observation plane under
      // ADR-061. A local session map is never accepted as connection evidence.
      minimizedConversations,
      ...(candidate.chatScrollPositions === undefined ? {} : { chatScrollPositions: candidate.chatScrollPositions }),
      canvasWidth: candidate.canvasWidth,
      canvasCollapsed: candidate.canvasCollapsed,
    };
  }

  /** Remove a project’s selection, presentation and Resume acknowledgements without touching service-owned project data. */
  forgetProject(projectId: string): void {
    this.#resume.projectIds = this.#resume.projectIds.filter(id => id !== projectId);
    const current = this.#read();
    this.#write({
      ...current,
      ...(current.selectedProjectId === projectId
        ? { selectedProjectId: undefined, selectedProjectName: undefined }
        : {}),
      presentations: current.presentations.filter(
        (entry) => entry.projectId !== projectId,
      ),
      resumedProjectIds: current.resumedProjectIds.filter(
        (id) => id !== projectId,
      ),
    });
  }

  /** Treat unavailable, oversized or malformed storage as empty, sanitizing persisted coordinates before returning them. */
  #read(): PersistedResumeState {
    let raw: string | null;
    try {
      raw = this.#storage.getItem(STORAGE_KEY);
    } catch {
      return emptyState();
    }
    if (raw === null || raw.length > MAX_SERIALIZED_BYTES) {
      if (raw !== null) this.#remove();
      return emptyState();
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isObject(parsed) || parsed["schemaVersion"] !== SCHEMA_VERSION) {
        this.#remove();
        return emptyState();
      }
      const selectedProjectId =
        parsed["selectedProjectId"] === undefined
          ? undefined
          : isIdentifier(parsed["selectedProjectId"])
            ? parsed["selectedProjectId"]
            : undefined;
      const resumedServiceInstanceId = isServiceInstanceId(
        parsed["resumedServiceInstanceId"],
      )
        ? parsed["resumedServiceInstanceId"]
        : undefined;
      const resumedProjectIds = Array.isArray(parsed["resumedProjectIds"])
        ? parsed["resumedProjectIds"]
          .filter(isIdentifier)
          .filter((projectId, index, values) =>
            values.indexOf(projectId) === index
          )
          .slice(-MAX_PROJECTS)
        : resumedServiceInstanceId !== undefined && selectedProjectId !== undefined
          ? [selectedProjectId]
          : [];
      const rawPresentations = Array.isArray(parsed["presentations"])
        ? parsed["presentations"].slice(-MAX_PROJECTS)
        : [];
      const presentations = rawPresentations
        .map(sanitizePresentation)
        .filter(
          (entry): entry is PersistedPresentation => entry !== undefined,
        );
      return {
        schemaVersion: SCHEMA_VERSION,
        ...(selectedProjectId === undefined ? {} : { selectedProjectId }),
        ...(selectedProjectId === undefined ? {} : { selectedProjectName: projectLabel(parsed["selectedProjectName"]) }),
        ...(resumedServiceInstanceId === undefined
          ? {}
          : { resumedServiceInstanceId }),
        resumedProjectIds,
        presentations,
      };
    } catch {
      this.#remove();
      return emptyState();
    }
  }

  /** Persist within the serialized string-length cap; unavailable browser storage does not block project use. */
  #write(state: PersistedResumeState): void {
    const serialized = JSON.stringify(state);
    if (serialized.length > MAX_SERIALIZED_BYTES) return;
    try {
      this.#storage.setItem(STORAGE_KEY, serialized);
    } catch {
      // Losing Tier-B state degrades ergonomics only. It must never block project use.
    }
  }

  /** Best-effort removal of an invalid presentation cache. */
  #remove(): void {
    try {
      this.#storage.removeItem(STORAGE_KEY);
    } catch {
      // A broken local view-state store is equivalent to an empty cache.
    }
  }
}

/** Create an empty versioned presentation cache without any remembered Resume acknowledgements. */
function emptyState(): PersistedResumeState {
  return {
    schemaVersion: SCHEMA_VERSION,
    resumedProjectIds: [],
    presentations: [],
  };
}

/** Accept a bounded nonempty service identity with no control characters. */
function isServiceInstanceId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Project names are a bounded navigation label, never a source of project or chat content. */
function projectLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 256 && value.trim() !== "" &&
    !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
}

/** Project only supported bounded presentation fields, dropping malformed snapshots and invalid conversation counters. */
function sanitizePresentation(value: unknown): PersistedPresentation | undefined {
  if (!isObject(value)) return undefined;
  const projectId = value["projectId"];
  const authorizationGeneration = value["authorizationGeneration"];
  const projectRevision = value["projectRevision"];
  const screen = value["screen"];
  const workspaceLaunched = value["workspaceLaunched"];
  const activeViewFilter = value["activeViewFilter"];
  const activeChannel = channel(value["activeChannel"]);
  const canvasWidth =
    value["canvasWidth"] === undefined
      ? DEFAULT_CANVAS_WIDTH
      : value["canvasWidth"];
  const canvasCollapsed =
    value["canvasCollapsed"] === undefined
      ? false
      : value["canvasCollapsed"];
  if (
    !isIdentifier(projectId) ||
    !isIdentifier(authorizationGeneration) ||
    !Number.isSafeInteger(projectRevision) ||
    (projectRevision as number) < 1 ||
    (screen !== "setup" && screen !== "workspace") ||
    typeof workspaceLaunched !== "boolean" ||
    (activeViewFilter !== "committed" &&
      activeViewFilter !== "allActivity") ||
    activeChannel === undefined ||
    !isObject(value["minimizedConversations"]) ||
    !Number.isSafeInteger(canvasWidth) ||
    (canvasWidth as number) < MIN_CANVAS_WIDTH ||
    (canvasWidth as number) > MAX_CANVAS_WIDTH ||
    typeof canvasCollapsed !== "boolean"
  ) {
    return undefined;
  }
  const minimizedConversations: Record<string, number> = {};
  for (const [key, count] of Object.entries(
    value["minimizedConversations"],
  ).slice(0, 64)) {
    if (
      /^(?:agent|pair):[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(key) &&
      Number.isSafeInteger(count) &&
      (count as number) >= 0
    ) {
      minimizedConversations[key] = count as number;
    }
  }
  return {
    ...sidebarPresentation(value),
    projectId,
    authorizationGeneration,
    projectRevision: projectRevision as number,
    screen,
    workspaceLaunched,
    activeChannel,
    activeViewFilter,
    minimizedConversations,
    ...(value["chatScrollPositions"] === undefined ? {} : {
      chatScrollPositions: sanitizeChatScrollPositions(value["chatScrollPositions"]),
    }),
    canvasWidth: canvasWidth as number,
    canvasCollapsed,
  };
}

/** Retain current team coordinates or fall back to Manager/command chat; room availability is rechecked by its service projection. */
function authorizedChannel(
  value: ChannelSelection,
  project: ResumeProject,
): ChannelSelection {
  if (value.kind === "command" || value.kind === "team") return value;
  // A cached room coordinate grants no work or data authority. Its current
  // authenticated projection determines availability when the view opens.
  if (value.kind === "chatroom") return value;
  const agents = [
    ...(project.team.manager === undefined ? [] : [project.team.manager]),
    ...project.team.consultants,
  ];
  if (
    value.kind === "agent" &&
    agents.some(({ id }) => id === value.agentId)
  ) {
    return value;
  }
  if (
    value.kind === "pair" &&
    project.team.consultants.some(({ id }) => id === value.consultantId)
  ) {
    return value;
  }
  return project.team.manager === undefined
    ? { kind: "command" }
    : { kind: "agent", agentId: project.team.manager.id };
}

/** Parse supported conversation coordinates and translate obsolete planning-studio coordinates to Project Chat. */
function channel(value: unknown): ChannelSelection | undefined {
  if (!isObject(value)) return undefined;
  if (value["kind"] === "chatroom" && typeof value["roomId"] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value["roomId"])) {
    return { kind: "chatroom", roomId: value["roomId"] };
  }
  if (value["kind"] === "command" || value["kind"] === "team") {
    return { kind: value["kind"] };
  }
  if (value["kind"] === "agent" && isIdentifier(value["agentId"])) {
    return { kind: "agent", agentId: value["agentId"] };
  }
  if (
    value["kind"] === "planningStudio" &&
    isIdentifier(value["studioId"])
  ) {
    // ADR-154: obsolete presentation coordinates reopen Project Chat, not an archive.
    return { kind: "team" };
  }
  if (
    value["kind"] === "pair" &&
    isIdentifier(value["consultantId"])
  ) {
    return { kind: "pair", consultantId: value["consultantId"] };
  }
  return undefined;
}

/** Require the bounded project/agent identifier syntax used in presentation coordinates. */
function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  );
}

/** Exclude null and arrays before reading untrusted cached object fields. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
