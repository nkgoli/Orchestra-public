/**
 * ADR-353: export one settled project to an `.orchestra-project` archive, and import such an archive as untrusted input
 * through a staged, previewed and confirmed command. The code travels through Git, never in the archive: export records
 * the branch and commits, and import binds the human's own clone once it holds them. The history, the arrival changes and
 * the registry entry commit in one event-store transaction; files and custody set up before it are journaled and removed
 * if it fails.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  PROJECT_ARCHIVE_FORMAT, PROJECT_ARCHIVE_KIND, PROJECT_ARCHIVE_MAX_HISTORY_BYTES, ProjectArchiveFormatError, createRegisteredProject,
  parseArchivedEvent, parseArchivedProject, parseArchivedSigningKey, parseArchivedUsage, parseProjectArchiveManifest, portableTeam,
  type ArchivedProject, type ArchivedSigningKey, type CommittedDomainEvent, type ProjectAgentBinding, type ProjectArchiveCounts,
  type ProjectArchiveManifest, type ProjectRegistryState, type RegisteredProject,
} from "../../domain/index.js";
import {
  PROJECT_CHECK_OUTPUT_AGGREGATE_TYPE, PROJECT_CHECK_RUN_AGGREGATE_TYPE, PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, ProjectGitHubService,
  TASK_TOKEN_GRANT_AGGREGATE_TYPE, type ProjectCheckService, type ProjectRegistryAuthority, type ProjectRegistryService,
} from "../../application/index.js";
import {
  parseProjectRepositoryFacts,
  type AppendDomainEventRequest, type ArchivedDomainEvent, type ClockPort, type ContextSigningTrustPort, type EventStorePort,
  type IdGeneratorPort, type ProjectArchiveFilesPort, type ProjectGitWorkspacePort, type ProjectRepositoryFacts,
  type UsageTelemetryStorePort,
} from "../../ports/index.js";
import { ProjectArchiveError, archivePathValid, digestFile, readArchive, writeArchive, type ArchiveEntryDigest } from "./archive-container.js";
import type {
  ProjectArchiveBlockerView, ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView, ProjectArchiveProjectView, ProjectArchiveReadinessView,
} from "@orchestra/schemas/wire/project-archive";

/** Why a project cannot leave yet; the app names each with what to do. */
export type ProjectArchiveBlocker = ProjectArchiveBlockerView;
export type ProjectArchiveReadiness = ProjectArchiveReadinessView;
/** The route adds the written file's label. */
export type ProjectArchiveExportReceipt = Omit<ProjectArchiveExportReceiptView, "fileLabel">;
/** What an import would bring and change; everything the service checked before the human confirms. */
export type ProjectArchiveImportPreview = ProjectArchiveImportPreviewView;

/** The route projects the registry for navigation. */
export interface ProjectArchiveImportReceipt {
  readonly project: ProjectArchiveProjectView;
  readonly registry?: ProjectRegistryState;
}

export interface ProjectArchiveServiceOptions {
  readonly tenantId: string;
  /** The human whose registry holds the projects (Mode A has one). */
  readonly subjectId: string;
  readonly events: EventStorePort;
  readonly usage: UsageTelemetryStorePort;
  readonly files: ProjectArchiveFilesPort;
  /** Absent when this installation has no Git custody; export and import are then unavailable. */
  readonly git?: ProjectGitWorkspacePort;
  readonly signing: ContextSigningTrustPort;
  readonly registry: Pick<ProjectRegistryService, "load" | "archiveArrivalAppend" | "recoverArchiveArrival">;
  readonly checks: Pick<ProjectCheckService, "settingsAggregateId" | "outputAggregateId" | "arrivalAppend">;
  readonly github: Pick<ProjectGitHubService, "arrivalAppend">;
  /** The composition's view of what is running or open in the project. */
  readonly readiness: (projectId: string) => Promise<readonly ProjectArchiveBlocker[]>;
  /** Whether this machine can run an agent as configured (runtime and model enabled). */
  readonly runnable: (agent: ProjectAgentBinding) => Promise<boolean>;
  /** Service-owned folder for staging, quarantine and the import journal. */
  readonly root: string;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
}

interface StagedImport {
  readonly importId: string;
  readonly folder: string;
  readonly content: string;
  readonly archiveDigest: string;
  readonly manifest: ProjectArchiveManifest;
  readonly project: ArchivedProject;
  readonly facts: ProjectRepositoryFacts;
  readonly key: ArchivedSigningKey;
  readonly expiresAt: number;
  readonly preview: ProjectArchiveImportPreview;
}

/** An event store that can read and restore a project's history. */
type HistoryStore = Required<Pick<EventStorePort, "readProjectHistory" | "readAggregateHistory" | "importProjectHistory">> & EventStorePort;

const STAGED_IMPORT_MILLISECONDS = 15 * 60_000;
const MAX_STAGED_IMPORTS = 4;
const HISTORY_PAGE = 2_000;
const ENTRY_ORDER = ["project.json", "repository.json", "history/", "keys/", "files/"];

/** A typed refusal with an HTTP status for the route's error envelope. */
export class ProjectArchiveRefusal extends Error {
  override readonly name = "ProjectArchiveRefusal";
  readonly orchestraReasonCode: string;
  constructor(readonly reasonCode: string, readonly statusCode: number, readonly blockers?: readonly ProjectArchiveBlocker[]) {
    super(reasonCode);
    this.orchestraReasonCode = reasonCode;
  }
}

function refuse(reasonCode: string, statusCode = 409, blockers?: readonly ProjectArchiveBlocker[]): never {
  throw new ProjectArchiveRefusal(reasonCode, statusCode, blockers);
}

/** Map an archive or format failure to one typed refusal; anything else stays an internal failure. */
function refusalFrom(error: unknown): unknown {
  if (error instanceof ProjectArchiveRefusal) return error;
  if (error instanceof ProjectArchiveError || error instanceof ProjectArchiveFormatError) return new ProjectArchiveRefusal(error.reasonCode, 400);
  const reason = typeof error === "object" && error !== null && "reasonCode" in error ? String((error as { reasonCode: unknown }).reasonCode) : undefined;
  if (reason !== undefined && /^PROJECT_(?:GIT_)?ARCHIVE_[A-Z_]+$/u.test(reason)) return new ProjectArchiveRefusal(reason, reason.endsWith("_PRESENT") ? 409 : 400);
  return error;
}

/** Export and staged import of whole projects. */
export class ProjectArchiveService {
  readonly #options: ProjectArchiveServiceOptions;
  readonly #imports = new Map<string, StagedImport>();
  /** Committed imports, so a replayed confirmation (a lost response) returns the same project. */
  readonly #committed = new Map<string, { readonly id: string; readonly name: string }>();
  readonly #busy = new Set<string>();

  constructor(options: ProjectArchiveServiceOptions) {
    this.#options = options;
  }

  /** What still keeps the project from leaving. */
  async readiness(projectId: string): Promise<ProjectArchiveReadiness> {
    await this.#registered(projectId);
    const blockers = await this.#options.readiness(projectId);
    return { projectId, ready: blockers.length === 0, blockers };
  }

  /** Write the settled project to `target`; refuses with the blockers while anything runs or is open. */
  async export(projectId: string, target: string): Promise<ProjectArchiveExportReceipt> {
    const project = await this.#registered(projectId);
    const events = this.#historyStore();
    const describeRepository = this.#options.git?.describeProjectRepository?.bind(this.#options.git);
    if (describeRepository === undefined) refuse("PROJECT_ARCHIVE_UNAVAILABLE", 503);
    const blockers = await this.#options.readiness(projectId);
    if (blockers.length > 0) refuse("PROJECT_ARCHIVE_NOT_READY", 409, blockers);
    const lock = `export:${projectId}`;
    if (this.#busy.has(lock)) refuse("PROJECT_ARCHIVE_BUSY");
    this.#busy.add(lock);
    const stage = await this.#folder("export");
    try {
      const history = await this.#writeHistory(events, projectId, stage);
      const usage = await this.#options.usage.read({ tenantId: this.#options.tenantId, projectId });
      await writeFile(join(stage, "history", "usage.jsonl"), usage.map((record) => `${JSON.stringify(record)}\n`).join(""));
      const files = await this.#options.files.exportProject(projectId, stage);
      // The code is not copied: the human pushes this branch and clones or pulls it on the other machine.
      const repository = await describeRepository(projectId);
      await writeFile(join(stage, "repository.json"), JSON.stringify(repository));
      await mkdir(join(stage, "keys"), { recursive: true });
      await writeFile(join(stage, "keys", "context-signing.json"), JSON.stringify({ version: "ed25519-v1", ...this.#options.signing.currentKey() }));
      const archived: ArchivedProject = {
        id: project.id, name: project.name, organization: project.organization, environment: project.environment,
        dataClassification: project.dataClassification, definitionSchemaVersion: project.definitionSchemaVersion,
        definition: project.definition as unknown as ArchivedProject["definition"], team: portableTeam(project.team).team, createdAt: project.createdAt,
      };
      await writeFile(join(stage, "project.json"), JSON.stringify(archived));
      const after = await this.#options.readiness(projectId);
      if (after.length > 0) refuse("PROJECT_ARCHIVE_NOT_READY", 409, after);
      const tail = await events.readProjectFeedTail({ tenantId: this.#options.tenantId, projectId, limit: 1 });
      if (tail.events.at(-1)?.projectFeed?.position !== history.lastPosition) refuse("PROJECT_ARCHIVE_PROJECT_CHANGED");
      const entries = await this.#digests(stage);
      const counts: ProjectArchiveCounts = { events: history.events, tasks: history.tasks, measurements: usage.length, files: files.files,
        bytes: entries.reduce((total, entry) => total + entry.bytes, 0) };
      const manifest: ProjectArchiveManifest = { kind: PROJECT_ARCHIVE_KIND, format: PROJECT_ARCHIVE_FORMAT,
        project: { id: project.id, name: project.name }, exportedAt: this.#options.clock.now(), counts, entries };
      const written = await writeArchive(target, [
        { path: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) },
        ...entries.map((entry) => ({ path: entry.path, file: join(stage, ...entry.path.split("/")), expected: entry })),
      ]);
      return { projectId, bytes: written.bytes, counts, repository: repositoryView(repository) };
    } catch (error) {
      throw refusalFrom(error);
    } finally {
      this.#busy.delete(lock);
      await rm(stage, { recursive: true, force: true });
    }
  }

  /** Copy the archive into quarantine, verify every part and describe what an import would bring and change. */
  async stageImport(source: string): Promise<ProjectArchiveImportPreview> {
    await this.#prune();
    if (this.#imports.size >= MAX_STAGED_IMPORTS) refuse("PROJECT_ARCHIVE_BUSY");
    this.#historyStore();
    const folder = await this.#folder("import");
    const content = join(folder, "content");
    await mkdir(content);
    try {
      const archive = await digestFile(source);
      const entries = await readArchive(source, content);
      if (entries[0]?.path !== "manifest.json") refuse("PROJECT_ARCHIVE_MANIFEST_MISSING", 400);
      const manifest = parseProjectArchiveManifest(await this.#json(content, "manifest.json"), archivePathValid);
      const extracted = new Map(entries.slice(1).map((entry) => [entry.path, entry]));
      if (extracted.size !== manifest.entries.length || manifest.entries.some((entry) => {
        const found = extracted.get(entry.path);
        return found === undefined || found.bytes !== entry.bytes || found.sha256 !== entry.sha256;
      })) refuse("PROJECT_ARCHIVE_DIGEST_MISMATCH", 400);
      const projectId = manifest.project.id;
      const project = parseArchivedProject(await this.#json(content, "project.json"), projectId);
      if (project.name !== manifest.project.name) refuse("PROJECT_ARCHIVE_PROJECT_MISMATCH", 400);
      const { team, needsSetup } = portableTeam(project.team, await this.#runnableCheck(project.team));
      // The registry's own rules, before anything is restored: the entry this import would add must be one it accepts.
      let arriving: RegisteredProject;
      try {
        const transition = createRegisteredProject(undefined, { ...registryEntry(project, team), occurredAt: this.#options.clock.now() }, "projectImported");
        if (!("project" in transition)) throw new Error("PROJECT_ARCHIVE_PROJECT_INVALID");
        arriving = transition.project;
      } catch { refuse("PROJECT_ARCHIVE_PROJECT_INVALID", 400); }
      let facts: ProjectRepositoryFacts;
      try { facts = parseProjectRepositoryFacts(await this.#json(content, "repository.json")); } catch { refuse("PROJECT_ARCHIVE_ENTRY_INVALID", 400); }
      const key = parseArchivedSigningKey(await this.#json(content, "keys/context-signing.json"));
      const history = await this.#scanHistory(content, projectId);
      const measurements = await this.#scanUsage(content, projectId);
      if (history.events !== manifest.counts.events || measurements !== manifest.counts.measurements) refuse("PROJECT_ARCHIVE_COUNTS_MISMATCH", 400);
      const githubRepository = ProjectGitHubService.connectedRepository(history.latestGitHub);
      const importId = `project-import:${this.#options.ids.nextId()}`;
      const expiresAt = Date.parse(this.#options.clock.now()) + STAGED_IMPORT_MILLISECONDS;
      const preview: ProjectArchiveImportPreview = {
        importId, expiresAt: new Date(expiresAt).toISOString(), project: { id: projectId, name: arriving.name },
        exportedAt: manifest.exportedAt, counts: manifest.counts,
        repository: repositoryView(facts),
        arrival: {
          checksTurnedOff: checkNames(history.latestChecks),
          ...(githubRepository === undefined ? {} : { githubDisconnected: `${githubRepository.owner}/${githubRepository.name}` }),
          agentsNeedingSetup: needsSetup.map(({ name, runtimeKind, model }) => ({ name, ...(runtimeKind === undefined ? {} : { runtimeKind }),
            ...(model === undefined ? {} : { model }) })),
        },
        ...(await this.#known(projectId) ? { blocked: "PROJECT_ARCHIVE_PROJECT_KNOWN" as const } : {}),
      };
      this.#imports.set(importId, { importId, folder, content, archiveDigest: archive.sha256, manifest, project, facts, key, expiresAt, preview });
      return preview;
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw refusalFrom(error);
    }
  }

  /** Forget a staged import and remove its quarantine. */
  async discardImport(importId: string): Promise<void> {
    const staged = this.#imports.get(importId);
    if (staged === undefined) return;
    this.#imports.delete(importId);
    await rm(staged.folder, { recursive: true, force: true });
  }

  /**
   * Bring a staged project in, working in the human's clone of its code: `folder` claims the folder grant for the arriving
   * project and returns its path. Custody and files are set up first and journaled; then one transaction commits the
   * history, the arrival changes and the registry entry. A replay of a committed import returns the same project; after a
   * refusal the preview stays, so the human can pull or choose another folder and confirm again.
   */
  async commitImport(importId: string, authority: ProjectRegistryAuthority, folder: (projectId: string) => string): Promise<ProjectArchiveImportReceipt> {
    const committed = this.#committed.get(importId);
    if (committed !== undefined) return { project: committed, ...await this.#registry(authority) };
    const staged = this.#imports.get(importId);
    if (staged === undefined || staged.expiresAt <= Date.parse(this.#options.clock.now())) refuse("PROJECT_ARCHIVE_IMPORT_EXPIRED", 404);
    const projectId = staged.project.id;
    const registryCommand = { idempotencyKey: `project-archive-import:${staged.archiveDigest}`, idempotencyFingerprint: `project-archive:${staged.archiveDigest}` };
    const recovered = await this.#options.registry.recoverArchiveArrival(registryCommand, authority);
    if (recovered !== undefined) {
      await this.discardImport(importId);
      return { project: { id: recovered.id, name: recovered.name }, ...await this.#registry(authority) };
    }
    const events = this.#historyStore();
    const adoptRepository = this.#options.git?.adoptProjectRepository?.bind(this.#options.git);
    const discardGit = this.#options.git?.discardRestoredProject?.bind(this.#options.git);
    if (adoptRepository === undefined || discardGit === undefined) refuse("PROJECT_ARCHIVE_UNAVAILABLE", 503);
    if (await this.#known(projectId)) refuse("PROJECT_ARCHIVE_PROJECT_KNOWN");
    const sourceRoot = folder(projectId);
    await this.#requireFreeFolder(sourceRoot, authority);
    const lock = `import:${projectId}`;
    if (this.#busy.has(lock)) refuse("PROJECT_ARCHIVE_BUSY");
    this.#busy.add(lock);
    const journal = this.#journal(projectId);
    try {
      await writeFile(journal, JSON.stringify({ projectId, archiveDigest: staged.archiveDigest, startedAt: this.#options.clock.now() }), { flag: "wx" })
        .catch(() => refuse("PROJECT_ARCHIVE_BUSY"));
      try {
        await adoptRepository({ projectId, sourceRoot, facts: staged.facts, restoreDigest: staged.archiveDigest }).catch((error: unknown) => {
          throw adoptionRefusal(error);
        });
        await this.#options.files.restoreProject(projectId, staged.content);
        for await (const line of lines(join(staged.content, "history", "usage.jsonl"))) {
          this.#options.usage.append(parseArchivedUsage(line, { tenantId: this.#options.tenantId, projectId }));
        }
        await this.#options.signing.trust({ projectId, keyId: staged.key.keyId, publicKey: staged.key.publicKey });
        const history = await this.#loadHistory(staged.content, projectId);
        const meta = (name: string) => ({ actor: { kind: "human", id: authority.actorId }, actorId: authority.actorId,
          correlationId: authority.correlationId, idempotencyKey: `project-archive-arrival:${name}:${staged.archiveDigest}` });
        const arrival = [
          this.#options.checks.arrivalAppend(projectId, latest(history, PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE, this.#options.checks.settingsAggregateId(projectId)), meta("checks")),
          this.#options.github.arrivalAppend(projectId, latest(history, "project_github_connection", projectId), meta("github")),
        ].filter((append): append is AppendDomainEventRequest => append !== undefined);
        const { team } = portableTeam(staged.project.team, await this.#runnableCheck(staged.project.team));
        const project = registryEntry(staged.project, team);
        for (let attempt = 1; ; attempt += 1) {
          const entry = await this.#options.registry.archiveArrivalAppend(project, registryCommand, authority);
          const result = await events.importProjectHistory({ tenantId: this.#options.tenantId, projectId, events: history, then: [...arrival, entry] });
          if (result.status === "imported") break;
          // Another registry change landed first: retry against the newer registry.
          if (result.status === "appendConflict" && result.index === arrival.length && result.result.status === "versionConflict" && attempt < 3) continue;
          refuse(result.status === "present" ? "PROJECT_ARCHIVE_PROJECT_KNOWN" : result.status === "invalid"
            ? "PROJECT_ARCHIVE_HISTORY_INVALID" : "PROJECT_ARCHIVE_ARRIVAL_CONFLICT", result.status === "invalid" ? 400 : 409);
        }
      } catch (error) {
        await discardGit(projectId, staged.archiveDigest).catch(() => undefined);
        await this.#options.files.discardProject(projectId).catch(() => undefined);
        throw error;
      } finally {
        await rm(journal, { force: true });
      }
      await this.discardImport(importId);
      this.#committed.set(importId, staged.preview.project);
      while (this.#committed.size > 32) this.#committed.delete(this.#committed.keys().next().value!);
      return { project: staged.preview.project, ...await this.#registry(authority) };
    } catch (error) {
      throw refusalFrom(error);
    } finally {
      this.#busy.delete(lock);
    }
  }

  /**
   * After a restart, remove what an import that never committed left behind, and every stale staging folder. Only
   * Orchestra-owned folders are touched (ADR-224).
   */
  async recover(authority: ProjectRegistryAuthority): Promise<void> {
    await mkdir(this.#options.root, { recursive: true });
    const registry = await this.#options.registry.load(authority);
    for (const name of await readdir(this.#options.root)) {
      const path = join(this.#options.root, name);
      if (name.startsWith("journal-") && name.endsWith(".json")) {
        let journal: { projectId?: unknown; archiveDigest?: unknown } | undefined;
        try { journal = JSON.parse(await readFile(path, "utf8")) as typeof journal; } catch { journal = undefined; }
        const projectId = typeof journal?.projectId === "string" ? journal.projectId : undefined;
        const digest = typeof journal?.archiveDigest === "string" ? journal.archiveDigest : undefined;
        if (projectId !== undefined && digest !== undefined && registry?.projects.some(({ id }) => id === projectId) !== true) {
          await this.#options.git?.discardRestoredProject?.(projectId, digest).catch(() => undefined);
          await this.#options.files.discardProject(projectId).catch(() => undefined);
        }
        await rm(path, { force: true });
      } else if (name.startsWith("export-") || name.startsWith("import-")) {
        await rm(path, { recursive: true, force: true });
      }
    }
    this.#imports.clear();
  }

  /** A folder another project already works in cannot also hold this one. */
  async #requireFreeFolder(sourceRoot: string, authority: ProjectRegistryAuthority): Promise<void> {
    const find = this.#options.git?.findProjectForFolder?.bind(this.#options.git);
    if (find === undefined) return;
    const projects = (await this.#options.registry.load(authority))?.projects.map(({ id }) => id) ?? [];
    const owner = await find(projects, sourceRoot).catch(() => "several");
    if (owner !== undefined) refuse("PROJECT_ARCHIVE_FOLDER_IN_USE");
  }

  /** The event store's history operations, or a typed unavailable refusal. */
  #historyStore(): HistoryStore {
    const store = this.#options.events;
    if (store.readProjectHistory === undefined || store.readAggregateHistory === undefined || store.importProjectHistory === undefined) {
      refuse("PROJECT_ARCHIVE_UNAVAILABLE", 503);
    }
    return store as HistoryStore;
  }

  async #registered(projectId: string): Promise<RegisteredProject> {
    const registry = await this.#options.registry.load({ tenantId: this.#options.tenantId, subjectId: this.#options.subjectId });
    const project = registry?.projects.find(({ id }) => id === projectId);
    if (project === undefined) refuse("PROJECT_ARCHIVE_PROJECT_MISSING", 404);
    return project;
  }

  async #registry(authority: ProjectRegistryAuthority): Promise<{ readonly registry?: ProjectRegistryState }> {
    const registry = await this.#options.registry.load(authority);
    return registry === undefined ? {} : { registry };
  }

  /** True when this installation already knows the project: registered, deleted, with history or with custody. */
  async #known(projectId: string): Promise<boolean> {
    const registry = await this.#options.registry.load({ tenantId: this.#options.tenantId, subjectId: this.#options.subjectId });
    if (registry?.projects.some(({ id }) => id === projectId) === true || registry?.deletions.some((deletion) => deletion.projectId === projectId) === true) return true;
    if ((await this.#options.events.readProjectFeedTail({ tenantId: this.#options.tenantId, projectId, limit: 1 })).events.length > 0) return true;
    try { return await this.#options.git?.readProject(projectId) !== undefined; } catch { return true; }
  }

  /** Page the history into `history/events.jsonl`, then the unpositioned aggregates the project owns. */
  async #writeHistory(events: HistoryStore, projectId: string, stage: string) {
    await mkdir(join(stage, "history"), { recursive: true });
    const handle = await open(join(stage, "history", "events.jsonl"), "wx");
    let count = 0;
    const tasks = new Set<string>();
    const runs = new Set<string>();
    let lastPosition: string | undefined;
    try {
      const write = async (archived: ArchivedDomainEvent) => {
        await handle.write(`${JSON.stringify(archived)}\n`);
        count += 1;
        if (archived.event.aggregate.type === "workItem") tasks.add(archived.event.aggregate.id);
        if (archived.event.aggregate.type === PROJECT_CHECK_RUN_AGGREGATE_TYPE) {
          const runId = (archived.event.payload["snapshot"] as { runId?: unknown } | undefined)?.runId;
          if (typeof runId === "string") runs.add(runId);
        }
        if (archived.event.projectFeed !== undefined) lastPosition = archived.event.projectFeed.position;
      };
      let page = await events.readProjectHistory({ tenantId: this.#options.tenantId, projectId, limit: HISTORY_PAGE });
      if (page.status === "shared") refuse("PROJECT_ARCHIVE_HISTORY_SHARED");
      const asOf = page.asOf;
      for (;;) {
        for (const archived of page.events) await write(archived);
        if (page.nextAfter === undefined || page.events.length < HISTORY_PAGE) break;
        const next = await events.readProjectHistory({ tenantId: this.#options.tenantId, projectId, asOf, after: page.nextAfter, limit: HISTORY_PAGE });
        if (next.status === "shared") refuse("PROJECT_ARCHIVE_HISTORY_SHARED");
        page = next;
      }
      const outputs = [...runs].map((runId) => ({ aggregateType: PROJECT_CHECK_OUTPUT_AGGREGATE_TYPE, aggregateId: this.#options.checks.outputAggregateId(runId) }));
      for (let start = 0; start === 0 || start < outputs.length; start += 1_000) {
        const extras = await events.readAggregateHistory({ tenantId: this.#options.tenantId, projectId, asOf, aggregates: outputs.slice(start, start + 1_000),
          ...(start === 0 ? { prefixes: [{ aggregateType: TASK_TOKEN_GRANT_AGGREGATE_TYPE, prefix: `${projectId}:` }] } : {}) });
        if (extras.status === "shared") refuse("PROJECT_ARCHIVE_HISTORY_SHARED");
        for (const archived of extras.events) await write(archived);
      }
    } finally {
      await handle.close();
    }
    return { events: count, tasks: tasks.size, lastPosition };
  }

  /** Every staged file's size and SHA-256, in the archive's fixed order. */
  async #digests(stage: string): Promise<readonly ArchiveEntryDigest[]> {
    const paths: string[] = [];
    const visit = async (directory: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await visit(join(directory, entry.name), path);
        else if (entry.isFile()) paths.push(path);
        else refuse("PROJECT_ARCHIVE_SOURCE_UNSUPPORTED", 500);
      }
    };
    await visit(stage, "");
    const rank = (path: string) => ENTRY_ORDER.findIndex((prefix) => prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix);
    paths.sort((left, right) => rank(left) - rank(right) || (left < right ? -1 : left > right ? 1 : 0));
    const digests: ArchiveEntryDigest[] = [];
    for (const path of paths) digests.push({ path, ...await digestFile(join(stage, ...path.split("/"))) });
    return digests;
  }

  /** Validate every history line and keep only what the preview needs. */
  async #scanHistory(content: string, projectId: string) {
    const file = join(content, "history", "events.jsonl");
    if ((await lstat(file)).size > PROJECT_ARCHIVE_MAX_HISTORY_BYTES) refuse("PROJECT_ARCHIVE_HISTORY_TOO_LARGE", 400);
    let events = 0;
    const tasks = new Set<string>();
    let latestChecks: CommittedDomainEvent | undefined;
    let latestGitHub: CommittedDomainEvent | undefined;
    const checksId = this.#options.checks.settingsAggregateId(projectId);
    for await (const line of lines(file)) {
      const { event } = parseArchivedEvent(line, { tenantId: this.#options.tenantId, projectId });
      events += 1;
      if (event.aggregate.type === "workItem") tasks.add(event.aggregate.id);
      if (event.aggregate.type === PROJECT_CHECK_SETTINGS_AGGREGATE_TYPE && event.aggregate.id === checksId) latestChecks = event;
      if (event.aggregate.type === "project_github_connection" && event.aggregate.id === projectId) latestGitHub = event;
    }
    return { events, tasks: tasks.size, latestChecks, latestGitHub };
  }

  async #scanUsage(content: string, projectId: string): Promise<number> {
    let count = 0;
    for await (const line of lines(join(content, "history", "usage.jsonl"))) {
      parseArchivedUsage(line, { tenantId: this.#options.tenantId, projectId });
      count += 1;
    }
    return count;
  }

  async #loadHistory(content: string, projectId: string): Promise<ArchivedDomainEvent[]> {
    const history: ArchivedDomainEvent[] = [];
    for await (const line of lines(join(content, "history", "events.jsonl"))) {
      history.push(parseArchivedEvent(line, { tenantId: this.#options.tenantId, projectId }));
    }
    return history;
  }

  /** Ask once per configured agent whether this machine can run it, for the synchronous team filter. */
  async #runnableCheck(team: ArchivedProject["team"]): Promise<(agent: ProjectAgentBinding) => boolean> {
    const runnable = new Set<string>();
    for (const agent of [...(team.manager === undefined ? [] : [team.manager]), ...team.consultants]) {
      if (agent.runtimeKind !== undefined && await this.#options.runnable(agent).catch(() => false)) runnable.add(agent.id);
    }
    return (agent) => runnable.has(agent.id);
  }

  async #json(content: string, path: string): Promise<unknown> {
    try { return JSON.parse(await readFile(join(content, ...path.split("/")), "utf8")); } catch { refuse("PROJECT_ARCHIVE_ENTRY_INVALID", 400); }
  }

  /** A fresh service-owned staging folder. */
  async #folder(kind: "export" | "import"): Promise<string> {
    await mkdir(this.#options.root, { recursive: true });
    const folder = join(this.#options.root, `${kind}-${createHash("sha256").update(this.#options.ids.nextId()).digest("hex").slice(0, 24)}`);
    await mkdir(folder);
    return folder;
  }

  #journal(projectId: string): string {
    return join(this.#options.root, `journal-${createHash("sha256").update(projectId).digest("hex").slice(0, 32)}.json`);
  }

  /** Drop expired staged imports and their quarantine. */
  async #prune(): Promise<void> {
    const now = Date.parse(this.#options.clock.now());
    for (const [id, staged] of this.#imports) {
      if (staged.expiresAt <= now) {
        this.#imports.delete(id);
        await rm(staged.folder, { recursive: true, force: true });
      }
    }
  }
}

/** What the app shows about the code: the branch and the commit it must have. */
function repositoryView(facts: ProjectRepositoryFacts): { readonly branch: string; readonly commit: string } {
  return { branch: facts.integrationRef.slice("refs/heads/".length), commit: facts.currentCommit };
}

/** The reasons a chosen folder cannot hold the code, as archive refusals the app can explain. */
function adoptionRefusal(error: unknown): unknown {
  const reason = typeof error === "object" && error !== null && "reasonCode" in error ? String((error as { reasonCode: unknown }).reasonCode) : undefined;
  if (reason === undefined) return error;
  if (/^PROJECT_GIT_ARCHIVE_[A-Z_]+$/u.test(reason)) return new ProjectArchiveRefusal(reason, reason.endsWith("_PRESENT") ? 409 : 400);
  if (reason === "PROJECT_GIT_SOURCE_HISTORY_UNSUPPORTED") return new ProjectArchiveRefusal("PROJECT_GIT_ARCHIVE_HISTORY_UNSUPPORTED", 400);
  if (reason.startsWith("PROJECT_GIT_SOURCE_") || reason === "PROJECT_GIT_WORKSPACE_OVERLAP") return new ProjectArchiveRefusal("PROJECT_GIT_ARCHIVE_FOLDER_UNUSABLE", 400);
  return error;
}

/** The newest archived event of one aggregate. */
function latest(history: readonly ArchivedDomainEvent[], type: string, id: string): CommittedDomainEvent | undefined {
  return history.findLast(({ event }) => event.aggregate.type === type && event.aggregate.id === id)?.event;
}

/** The names of the check commands the latest settings would run, within the check list's own bounds. */
function checkNames(event: CommittedDomainEvent | undefined): readonly string[] {
  const commands = (event?.payload["settings"] as { commands?: unknown } | undefined)?.commands;
  return Array.isArray(commands) ? commands.flatMap((command) => {
    const name = typeof command === "object" && command !== null ? (command as { name?: unknown }).name : undefined;
    return typeof name === "string" && name.trim().length > 0 && name.length <= 60 ? [name] : [];
  }).slice(0, 50) : [];
}

/** The registry entry an archived project arrives as, with its portable team. */
function registryEntry(project: ArchivedProject, team: ArchivedProject["team"]) {
  return { id: project.id, name: project.name, organization: project.organization, environment: project.environment,
    dataClassification: project.dataClassification, definitionSchemaVersion: project.definitionSchemaVersion,
    definition: project.definition as never, team };
}

/** Read a JSON-lines file one nonblank line at a time. */
async function* lines(file: string): AsyncGenerator<string> {
  const reader = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of reader) if (line.length > 0) yield line;
  } finally {
    reader.close();
  }
}
