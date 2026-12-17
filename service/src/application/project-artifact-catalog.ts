/**
 * ADR-316: one catalog of a project's artifacts over the stores that keep them, organized by type, what each
 * artifact is for. Each entry is read from a committed record: the message that gave an attachment, a
 * report's memory record, a diagram's or a design's events and a Task's Output submissions. Nothing is
 * written twice and bytes stay in their stores. The type an origin fixes is never inferred from a file's
 * format.
 */
import type { CommittedDomainEvent, ProjectDesignState, ProjectDiagramState, ProjectOutputContext, ProjectOutputSubmission,
  SubmittedOutputReference, WorkItemState } from "../domain/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, parseProjectDesignName, parseProjectDiagramName, projectDesignImageAddress, projectDesignScreenImages, type AdjustableLimitsPort } from "../domain/index.js";
import type { ManagerProjectMemoryItem, ProjectInputAttachmentReference } from "../ports/index.js";
import { CHANNEL_AGGREGATE, replayChannelEvents } from "./channel-event-codec.js";
import { projectDesignOutline, projectDesignSummary, projectDesignView } from "./project-design-view.js";
import { projectDiagramOutline, projectDiagramView } from "./project-diagram-view.js";

/** What an artifact is for, in the order people browse them. */
export const PROJECT_ARTIFACT_TYPES = ["input", "design", "research", "asset", "deliverable", "evidence"] as const;
export type ProjectArtifactType = typeof PROJECT_ARTIFACT_TYPES[number];

/** ADR-316 step 2: the media kinds people filter a type's artifacts by. A kind never decides a type. */
export const PROJECT_ARTIFACT_MEDIA = ["image", "document", "data", "other"] as const;
export type ProjectArtifactMedia = typeof PROJECT_ARTIFACT_MEDIA[number];

/** Bounds on what one list, read or overview returns; ADR-327: the page, text, files and overview bounds are the defaults the human sets in limits.json. */
export const PROJECT_ARTIFACT_LIMITS = { page: 50, title: 120, summary: 200, text: 64 * 1024, files: 200, overview: 6, overviewTitle: 48,
  overviewBytes: 1024 } as const;

/** One artifact at its current version, with the same metadata whatever its type. */
export interface ProjectArtifactEntry {
  /** `<source>:<key>`, cited as `Artifacts/<id>`. */
  readonly id: string;
  readonly type: ProjectArtifactType;
  readonly title: string;
  readonly summary?: string;
  /** The detected media type, for previews and filtering; absent for a deliverable's set of files. */
  readonly mediaType?: string;
  readonly byteLength?: number;
  readonly sha256?: string;
  readonly version: number;
  readonly savedBy: "human" | "agent";
  readonly savedAt: string;
  /** An Input's attachment, which a Task receives when its words cite the Input (ADR-420) or its `attachmentIds` list it. */
  readonly attachmentId?: string;
  /** The Task that delivered a deliverable. */
  readonly workItemId?: string;
  /** How many files a deliverable holds. */
  readonly files?: number;
  readonly cite: string;
}

/** A file the human gave the project, as the message that first gave it carries it. */
export interface ProjectArtifactInput extends ProjectInputAttachmentReference {
  readonly givenAt: string;
}

/** The records each store already keeps; the catalog reads them and writes nothing. */
export interface ProjectArtifactSources {
  readonly inputs: readonly ProjectArtifactInput[];
  readonly memory: readonly ManagerProjectMemoryItem[];
  readonly diagrams: readonly ProjectDiagramState[];
  /** ADR-360 step 4: the project's designs, Design artifacts beside its diagrams. */
  readonly designs?: readonly ProjectDesignState[];
  readonly outputs?: ProjectOutputContext | undefined;
}

/** The artifacts' stores as `<source>:` prefixes; an id's key is its store's own identity. */
const ID = /^(input|report|diagram|design|deliverable):([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})$/u;
/** ADR-461: a read-only content coordinate, resolved through current report records rather than a disk path. */
const REPORT_FILE_ID = /^report-file:([a-f0-9]{64})$/u;

/** Typed refusals for artifact reads, with the HTTP meaning the bridge gives them. */
export class ProjectArtifactError extends Error {
  /** Carry the stable reason code. */
  constructor(readonly code: "ARTIFACT_ID_INVALID" | "ARTIFACT_NOT_FOUND" | "ARTIFACT_VERSION_UNAVAILABLE" | "ARTIFACT_PATH_INVALID" | "ARTIFACT_FILTER_INVALID"
      | "ARTIFACT_MEDIA_UNAVAILABLE",
    readonly statusCode = code === "ARTIFACT_NOT_FOUND" || code === "ARTIFACT_VERSION_UNAVAILABLE" || code === "ARTIFACT_MEDIA_UNAVAILABLE" ? 404 : 400) {
    super(code);
    this.name = "ProjectArtifactError";
  }
}

/** Clip display text to its bound without breaking a word more than necessary. */
function clip(value: string, limit: number): string {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** One entry with its cite and bounded display fields. */
function entry(value: Omit<ProjectArtifactEntry, "cite">): ProjectArtifactEntry {
  return { ...value, title: clip(value.title, PROJECT_ARTIFACT_LIMITS.title),
    ...(value.summary === undefined ? {} : { summary: clip(value.summary, PROJECT_ARTIFACT_LIMITS.summary) }), cite: `Artifacts/${value.id}` };
}

/** The Task's latest submission, and how many it has made: each resubmission is the deliverable's next version. */
function deliverables(outputs: ProjectOutputContext | undefined): readonly { readonly latest: ProjectOutputSubmission; readonly version: number }[] {
  const byTask = new Map<string, ProjectOutputSubmission[]>();
  for (const submission of outputs?.submissions ?? []) byTask.set(submission.workItemId, [...byTask.get(submission.workItemId) ?? [], submission]);
  return [...byTask.values()].map((submissions) => {
    const ordered = [...submissions].sort((left, right) => left.submittedAt.localeCompare(right.submittedAt) || left.submissionId.localeCompare(right.submissionId));
    return { latest: ordered.at(-1)!, version: ordered.length };
  });
}

/** Task reports use output/ relative to the checkout. The sealed file list is relative to Output itself.
 * Preserve a real nested output/ folder and never guess when the recorded list is incomplete. */
export function submittedMediaPath(files: ReadonlySet<string>, requested: string): string {
  if (!requested.startsWith("output/") || files.has(requested)) return requested;
  const relative = requested.slice("output/".length);
  return files.has(relative) ? relative : requested;
}

/** Resolve a bare filename only within a complete, single-revision manifest. Preserve exact paths and custody checks. */
function submittedFilePath(latest: ProjectOutputSubmission, requested: string): string {
  if (latest.filesUnavailable || latest.fileCount !== latest.files.length || /[/\\:]/u.test(requested) ||
      requested === "." || latest.files.includes(requested)) return requested;
  const matches = latest.files.filter(file => file.endsWith(`/${requested}`));
  // Never guess between two exports. With a partial manifest a second match might be out of view.
  return matches.length === 1 ? matches[0]! : requested;
}

/**
 * The files the human gave the project: each attachment of a human message committed to one of
 * its conversations, once, from the message that first sent it. A file uploaded to a draft and
 * never sent was never given, and a message removed by policy gives nothing.
 */
export function projectArtifactInputs(events: readonly CommittedDomainEvent[], projectId: string): readonly ProjectArtifactInput[] {
  const channels = new Map<string, CommittedDomainEvent[]>();
  for (const event of events) {
    if (event.aggregate.type !== CHANNEL_AGGREGATE || event.projectFeed?.projectId !== projectId) continue;
    const history = channels.get(event.aggregate.id);
    if (history === undefined) channels.set(event.aggregate.id, [event]);
    else history.push(event);
  }
  const given = new Map<string, ProjectArtifactInput>();
  for (const history of channels.values()) {
    let messages;
    try {
      const { channel } = replayChannelEvents(history);
      if (channel.projectId !== projectId) continue;
      messages = channel.messages;
    } catch {
      // A conversation that does not replay gives no Inputs; the others still do.
      continue;
    }
    for (const message of messages) {
      if (message.authorKind !== "human" || message.tombstone !== undefined) continue;
      for (const attachment of message.attachments ?? []) {
        const earlier = given.get(attachment.attachmentId);
        if (earlier !== undefined && earlier.givenAt <= message.committedAt) continue;
        given.set(attachment.attachmentId, { attachmentId: attachment.attachmentId, versionId: attachment.versionId, safeName: attachment.safeName,
          detectedMediaType: attachment.detectedMediaType, byteLength: attachment.byteLength, contentDigest: attachment.contentDigest,
          givenAt: message.committedAt });
      }
    }
  }
  return [...given.values()];
}

/**
 * Every artifact the sources hold, newest first, each with the type its origin fixes: an
 * attachment is an Input, a report Research, a diagram or a design a Design and a Task's Output
 * a Deliverable (ADR-316, section 2; ADR-360 step 4).
 */
export function projectArtifactEntries(sources: ProjectArtifactSources): readonly ProjectArtifactEntry[] {
  const entries: ProjectArtifactEntry[] = [
    ...sources.inputs.filter((input) => /^attachment:[a-f0-9]{64}$/u.test(input.attachmentId)).map((input) => entry({
      id: `input:${input.attachmentId.slice("attachment:".length)}`, type: "input", title: input.safeName, mediaType: input.detectedMediaType,
      byteLength: input.byteLength, sha256: input.contentDigest.replace(/^sha256:/u, ""), version: 1, savedBy: "human", savedAt: input.givenAt,
      attachmentId: input.attachmentId,
    })),
    ...sources.memory.flatMap((item) => item.report === undefined || !ID.test(`report:${item.recordId}`) ? [] : [entry({
      id: `report:${item.recordId}`, type: "research", title: item.report.title || "Discussion report",
      ...(item.report.summary === undefined ? {} : { summary: item.report.summary }), mediaType: "text/markdown",
      byteLength: item.report.byteLength, sha256: item.report.sha256, version: item.version,
      savedBy: item.origin === "humanRecorded" ? "human" : "agent", savedAt: item.freshness,
    })]),
    ...sources.diagrams.flatMap((state) => state.document === undefined ? [] : [entry({
      id: `diagram:${state.name}`, type: "design", title: state.document.title,
      ...(state.document.summary === undefined ? {} : { summary: state.document.summary }), mediaType: "application/json",
      version: state.version, savedBy: state.savedBy.kind, savedAt: state.savedAt,
    })]),
    ...(sources.designs ?? []).flatMap((state) => state.document === undefined ? [] : [entry({
      id: `design:${state.name}`, type: "design", title: state.document.title,
      ...(state.document.summary === undefined ? {} : { summary: state.document.summary }), mediaType: "application/json",
      // ADR-389: a subagent's save is an agent's, as the catalog names who saved.
      version: state.version, savedBy: state.savedBy.kind === "human" ? "human" : "agent", savedAt: state.savedAt,
    })]),
    ...deliverables(sources.outputs).flatMap(({ latest, version }) => !ID.test(`deliverable:${latest.workItemId}`) ? [] : [entry({
      id: `deliverable:${latest.workItemId}`, type: "deliverable", title: latest.title || "Delivered files",
      sha256: latest.outputRevision, version, savedBy: "agent", savedAt: latest.submittedAt, workItemId: latest.workItemId, files: latest.fileCount,
    })]),
  ];
  return entries.sort((left, right) => right.savedAt.localeCompare(left.savedAt) || left.id.localeCompare(right.id));
}

/**
 * An artifact's media kind, from its detected media type: an image, a document (text, Markdown or
 * PDF), data (JSON or CSV), or anything else, such as a deliverable's set of files (ADR-316 step 2).
 */
export function projectArtifactMedia(artifact: Pick<ProjectArtifactEntry, "mediaType">): ProjectArtifactMedia {
  const mediaType = artifact.mediaType?.toLowerCase();
  if (mediaType === undefined) return "other";
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType === "application/json" || mediaType.endsWith("+json") || mediaType === "text/csv") return "data";
  if (mediaType.startsWith("text/") || mediaType === "application/pdf") return "document";
  return "other";
}

/** How many artifacts of each type there are; every type is named, so an absent one reads as zero. */
export function projectArtifactCounts(entries: readonly ProjectArtifactEntry[]): Readonly<Record<ProjectArtifactType, number>> {
  const counts = Object.fromEntries(PROJECT_ARTIFACT_TYPES.map((type) => [type, 0])) as Record<ProjectArtifactType, number>;
  for (const { type } of entries) counts[type] += 1;
  return counts;
}

const OUTPUT_REFERENCE = /^artifact:project-output-revision:([a-f0-9]{32}|[a-f0-9]{64})$/u;

/** Only a sealed output reference identifies a Task deliverable. Submission receipts are not catalog IDs. */
export function submittedArtifactId(workItemId: string, refs: readonly string[]): string | undefined {
  const id = `deliverable:${workItemId}`;
  return ID.test(id) && refs.some(ref => OUTPUT_REFERENCE.test(ref)) ? id : undefined;
}

/**
 * A layout can arrive before the artwork. Match only the referenced Tasks' latest
 * submissions, even when closed, against their saved file lists. Never walk the checkout.
 * Recompute after delivery even when the design itself hasn't changed.
 */
export async function projectDesignSummaries(designs: readonly (ProjectDesignState & { readonly document: NonNullable<ProjectDesignState["document"]> })[],
  tasks: readonly { readonly state: Pick<WorkItemState, "id" | "submissions"> }[],
  readFiles: (revision: string) => Promise<readonly string[] | undefined>) {
  if (!designs.length) return [];
  const byId = new Map(tasks.map(({ state }) => [`deliverable:${state.id}`, state]));
  const manifests = new Map<string, ReadonlySet<string> | undefined>();
  const summaries = [];
  for (const state of designs) {
    const summary = projectDesignSummary(state);
    const pending = new Set(summary.pendingScreens);
    const { document } = state;
    for (const screen of document.screens) {
      if (pending.has(screen.id)) continue;
      if (document.format === "html" && !screen.html?.includes("deliverable:") && !document.css?.includes("deliverable:")) continue;
      for (const image of projectDesignScreenImages(document, screen)) {
        const { id, path } = projectDesignImageAddress(image);
        if (!path) continue;
        const submission = byId.get(id)?.submissions.findLast(item => item.artifactRefs.some(ref => OUTPUT_REFERENCE.test(ref)));
        const revision = submission?.artifactRefs.find(ref => OUTPUT_REFERENCE.test(ref))?.split(":").at(-1);
        if (!revision) { pending.add(screen.id); break; }
        if (!manifests.has(revision)) {
          // A failed manifest read holds only its dependent screens. Older submissions
          // without a manifest keep their original receipt-based availability.
          const files = await readFiles(revision).catch(() => []);
          manifests.set(revision, files && new Set(files));
        }
        const files = manifests.get(revision);
        if (files && !files.has(submittedMediaPath(files, path))) {
          pending.add(screen.id);
          break;
        }
      }
    }
    summaries.push(pending.size ? { ...summary, pendingScreens: [...pending] } : summary);
  }
  return summaries;
}

/** How the Agent finds, reads, cites and hands over artifacts. */
export const PROJECT_ARTIFACT_GUIDANCE = "artifact_list gives IDs. artifact_read accepts id or cite (Artifacts/<id>). " +
  "A Task that cites an input (Artifacts/input:<id>) receives that file, so cite each image or file the human gave that a Task needs.";

/** ADR-420: an Input's artifact path, as a Task cites it. */
const INPUT_CITE = /(?<![A-Za-z0-9_])Artifacts\/input:([a-f0-9]{64})(?![A-Za-z0-9])/gu;

/**
 * ADR-420: the attachments of the Inputs some words cite as `Artifacts/input:<id>`, each once in the order they first
 * appear. Whether each names an Input of the project is for the caller to check.
 */
export function projectInputCitations(texts: readonly string[]): string[] {
  const ids: string[] = [];
  for (const text of texts) {
    for (const [, digest] of text.matchAll(INPUT_CITE)) {
      const id = `attachment:${digest!}`;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

/** ADR-420: the Inputs a Task's words cite, as many as one Task receives. */
export function citedProjectInputIds(texts: readonly string[], limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS): string[] {
  return projectInputCitations(texts).slice(0, limits.value("taskInputCount"));
}

/**
 * The Agent's overview line: counts per type and the newest artifacts that fit, at most six,
 * within 1 KiB (ADR-316, section 5). Long citations name fewer; the counts cover every artifact.
 */
export function projectArtifactOverview(entries: readonly ProjectArtifactEntry[], limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {
  const newest = entries.slice(0, limits.value("agentOverviewArtifacts"))
    .map(({ cite, type, title }) => ({ cite, type, title: clip(title, limits.value("agentOverviewArtifactTitleCharacters")) }));
  const overview = { counts: projectArtifactCounts(entries), newest, guidance: PROJECT_ARTIFACT_GUIDANCE };
  const encoder = new TextEncoder();
  const overviewBytes = limitAmount(limits, "agentOverviewArtifactKib");
  while (newest.length > 0 && encoder.encode(JSON.stringify(overview)).length > overviewBytes) newest.pop();
  return overview;
}

/** Which artifacts a caller may see: the Agent every Input, a subagent only those assigned to its Task (ADR-076). */
export interface ProjectArtifactScope<Authority> {
  readonly tenantId: string;
  readonly projectId: string;
  readonly inputs: "all" | readonly string[];
  /** ADR-420: where the caller's workspace holds its copy of each of its Inputs, by attachment, so a read can name it. */
  readonly inputCopies?: ReadonlyMap<string, string>;
  /** The caller's own authority, for reads its store checks itself, such as a report's standing. */
  readonly authority: Authority;
}

/** The stores' reads, injected by the composition. */
export interface ProjectArtifactCatalogDependencies<Authority> {
  /** The stores' committed records for one project, read together. */
  sources(projectId: string): Promise<ProjectArtifactSources>;
  readInput(projectId: string, attachmentId: string): Promise<Uint8Array | undefined>;
  readReport(recordId: string, authority: Authority): Promise<string>;
  readDiagram(tenantId: string, projectId: string, name: string, revision?: number): Promise<ProjectDiagramState | undefined>;
  /** ADR-360 step 4: a design at its latest or an earlier revision, as the design routes read it. */
  readDesign(tenantId: string, projectId: string, name: string, revision?: number): Promise<ProjectDesignState | undefined>;
  readOutputFile(projectId: string, reference: SubmittedOutputReference, path: string): Promise<{ readonly content: string; readonly mediaType: string; readonly truncated: boolean }>;
  /** ADR-316 step 2: one delivered image or PDF's bytes, as the Output media route reads them. */
  readOutputMedia?(projectId: string, reference: SubmittedOutputReference, path: string): Promise<{ readonly content: Uint8Array; readonly mediaType: string }>;
  /** ADR-327: the human-set page, text and file-list bounds. */
  readonly limits?: AdjustableLimitsPort;
}

/** A list request: an optional type, text and media kind, and the id after which the page starts. */
export interface ProjectArtifactFilter {
  readonly type?: ProjectArtifactType;
  readonly text?: string;
  /** ADR-316 step 2: people filter a type's artifacts by media kind. */
  readonly media?: ProjectArtifactMedia;
  readonly after?: string;
}

/** Media a reader can take as text. */
const TEXT_MEDIA = (mediaType: string): boolean => mediaType.startsWith("text/") || mediaType === "application/json";

/** ADR-316 step 2: the media a person previews in place, as the app's media view draws them. */
// ADR-488: WebP pictures too, which designs show.
const PREVIEW_MEDIA: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);

/** The sources a scope may see: every Input for the Agent, only its Task's for a subagent, none for a reader. */
function scopedSources<Authority>(scope: ProjectArtifactScope<Authority>, sources: ProjectArtifactSources): ProjectArtifactSources {
  if (scope.inputs === "all") return sources;
  const assigned = new Set(scope.inputs);
  return { ...sources, inputs: sources.inputs.filter(({ attachmentId }) => assigned.has(attachmentId)) };
}

/** Lists and reads a project's artifacts for one caller's scope. */
export class ProjectArtifactCatalog<Authority> {
  readonly #dependencies: ProjectArtifactCatalogDependencies<Authority>;

  /** Retain the stores' reads. */
  constructor(dependencies: ProjectArtifactCatalogDependencies<Authority>) {
    this.#dependencies = dependencies;
  }

  /** The limits in force, read at each call. */
  get #limits(): AdjustableLimitsPort {
    return this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }

  /** Every artifact the caller may see, newest first. */
  async entries(scope: ProjectArtifactScope<Authority>): Promise<readonly ProjectArtifactEntry[]> {
    return projectArtifactEntries(scopedSources(scope, await this.#dependencies.sources(scope.projectId)));
  }

  /** One page of metadata, with the counts per type the caller may see. */
  async list(scope: ProjectArtifactScope<Authority>, filter: ProjectArtifactFilter = {}) {
    if (filter.type !== undefined && !(PROJECT_ARTIFACT_TYPES as readonly string[]).includes(filter.type)) throw new ProjectArtifactError("ARTIFACT_FILTER_INVALID");
    if (filter.text !== undefined && (filter.text.length === 0 || filter.text.length > 120)) throw new ProjectArtifactError("ARTIFACT_FILTER_INVALID");
    if (filter.media !== undefined && !(PROJECT_ARTIFACT_MEDIA as readonly string[]).includes(filter.media)) throw new ProjectArtifactError("ARTIFACT_FILTER_INVALID");
    if (filter.after !== undefined && !ID.test(filter.after)) throw new ProjectArtifactError("ARTIFACT_ID_INVALID");
    const all = await this.entries(scope);
    const text = filter.text?.toLocaleLowerCase();
    const matching = all.filter((artifact) => (filter.type === undefined || artifact.type === filter.type) &&
      (filter.media === undefined || projectArtifactMedia(artifact) === filter.media) &&
      (text === undefined || `${artifact.title} ${artifact.summary ?? ""}`.toLocaleLowerCase().includes(text)));
    const start = filter.after === undefined ? 0 : matching.findIndex(({ id }) => id === filter.after) + 1;
    const page = this.#limits.value("artifactsPerPage");
    const artifacts = matching.slice(start, start + page);
    const next = start + page < matching.length ? artifacts.at(-1)?.id : undefined;
    return { artifacts, counts: projectArtifactCounts(all), ...(next === undefined ? {} : { next }) };
  }

  /**
   * One artifact's content at its current version, or a diagram or a design at an earlier
   * revision: a report's Markdown, a diagram's or a design's outline, a text Input's text, and a
   * deliverable's files or one of them. A binary Input names where its copy is instead.
   */
  async read(scope: ProjectArtifactScope<Authority>, id: string, options: { readonly version?: number; readonly path?: string } = {}) {
    const reportFile = REPORT_FILE_ID.exec(id);
    const match = ID.exec(id);
    if (match === null && reportFile === null) throw new ProjectArtifactError("ARTIFACT_ID_INVALID");
    const source = reportFile === null ? match![1]! : "report";
    const key = reportFile === null ? match![2]! : reportFile[1]!;
    if (options.version !== undefined && (!Number.isSafeInteger(options.version) || options.version < 1)) throw new ProjectArtifactError("ARTIFACT_VERSION_UNAVAILABLE");
    if (options.path !== undefined && source !== "deliverable") throw new ProjectArtifactError("ARTIFACT_PATH_INVALID");
    if (source === "diagram") {
      // Only a diagram's own name reaches its store, as the diagram routes require.
      try { parseProjectDiagramName(key); } catch { throw new ProjectArtifactError("ARTIFACT_ID_INVALID"); }
      const state = await this.#dependencies.readDiagram(scope.tenantId, scope.projectId, key, options.version);
      if (state?.document === undefined) throw new ProjectArtifactError(options.version === undefined ? "ARTIFACT_NOT_FOUND" : "ARTIFACT_VERSION_UNAVAILABLE");
      const [artifact] = projectArtifactEntries({ inputs: [], memory: [], diagrams: [state] });
      return { artifact: artifact!, outline: projectDiagramOutline(projectDiagramView({ ...state, document: state.document })) };
    }
    if (source === "design") {
      // Only a design's own name reaches its store, as the design routes require.
      try { parseProjectDesignName(key); } catch { throw new ProjectArtifactError("ARTIFACT_ID_INVALID"); }
      const state = await this.#dependencies.readDesign(scope.tenantId, scope.projectId, key, options.version);
      if (state?.document === undefined) throw new ProjectArtifactError(options.version === undefined ? "ARTIFACT_NOT_FOUND" : "ARTIFACT_VERSION_UNAVAILABLE");
      const [artifact] = projectArtifactEntries({ inputs: [], memory: [], diagrams: [], designs: [state] });
      const view = projectDesignView({ ...state, document: state.document });
      // ADR-366: the design's screens, so a reader can ask for each screen's image at this revision.
      const screens = view.screens.map(({ id, title, device }) => ({ id, title, device: device ?? "desktop" }));
      return { artifact: artifact!, outline: projectDesignOutline(view), ...(screens.length === 0 ? {} : { screens }) };
    }
    const sources = scopedSources(scope, await this.#dependencies.sources(scope.projectId));
    const reportRecord = reportFile === null ? undefined : sources.memory.find((item) => item.report?.sha256 === key &&
      item.report.path === `Reports/${key}.md` && ID.test(`report:${item.recordId}`));
    const resolvedId = reportFile === null ? id : reportRecord === undefined ? undefined : `report:${reportRecord.recordId}`;
    const artifact = projectArtifactEntries(sources).find((candidate) => candidate.id === resolvedId);
    if (artifact === undefined) throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
    // Only diagrams and designs keep readable earlier versions; a report's superseded bodies stay closed (ADR-206).
    if (options.version !== undefined && options.version !== artifact.version) throw new ProjectArtifactError("ARTIFACT_VERSION_UNAVAILABLE");
    if (source === "report") return { artifact, content: await this.#dependencies.readReport(artifact.id.slice("report:".length), scope.authority) };
    if (source === "input") {
      if (artifact.mediaType === undefined || !TEXT_MEDIA(artifact.mediaType)) {
        const file = `A ${artifact.mediaType ?? "binary"} file of ${artifact.byteLength ?? 0} bytes.`;
        const copy = artifact.attachmentId === undefined ? undefined : scope.inputCopies?.get(artifact.attachmentId);
        return { artifact, note: copy !== undefined ? `${file} Its copy is at ${copy} in your workspace.`
          : `${file} A Task that cites it as ${artifact.cite} finds its copy under inputs/ in its workspace; the Agent finds the copies of a message's attachments there too.` };
      }
      const bytes = await this.#dependencies.readInput(scope.projectId, `attachment:${key}`);
      if (bytes === undefined) throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
      const textBytes = limitAmount(this.#limits, "artifactReadKib");
      const truncated = bytes.byteLength > textBytes;
      return { artifact, content: new TextDecoder().decode(bytes.subarray(0, textBytes)), ...(truncated ? { truncated } : {}) };
    }
    const latest = deliverables(sources.outputs).find(({ latest: submission }) => submission.workItemId === key)?.latest;
    if (latest === undefined) throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
    if (options.path === undefined) {
      const files = latest.files.slice(0, this.#limits.value("filesPerArtifact"));
      return { artifact, files, ...(latest.fileCount > files.length || latest.filesUnavailable === true
        ? { filesOmitted: Math.max(0, latest.fileCount - files.length) } : {}) };
    }
    if (options.path.length === 0 || options.path.length > 512 || options.path.startsWith("/") || options.path.split(/[\\/]/u).includes("..")) {
      throw new ProjectArtifactError("ARTIFACT_PATH_INVALID");
    }
    const path = submittedFilePath(latest, options.path);
    let file: { readonly content: string; readonly mediaType: string; readonly truncated: boolean };
    try {
      file = await this.#dependencies.readOutputFile(scope.projectId,
        { workItemId: latest.workItemId, submissionId: latest.submissionId, outputRevision: latest.outputRevision }, path);
    } catch (error) {
      // ADR-316 step 2: the Output reader's refusals keep their meaning; a file that is not text, such as an archive, is named rather than read.
      const code = (error as { readonly code?: unknown } | undefined)?.code;
      if (code === "OUTPUT_FILE_NOT_FOUND") throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
      if (code === "OUTPUT_FILE_PATH_REFUSED") throw new ProjectArtifactError("ARTIFACT_PATH_INVALID");
      if (code === "OUTPUT_FILE_FORMAT_UNSUPPORTED") {
        return { artifact, path, note: "This delivered file is not text, so it is not read here. A Task finds it in the delivered Output." };
      }
      throw error;
    }
    return { artifact, path, content: file.content, mediaType: file.mediaType, ...(file.truncated ? { truncated: true } : {}) };
  }

  /**
   * ADR-389 stage B: each named artifact's current version, for those the scope sees, so a design
   * screen drawn with an image is drawn again once a delivered image changes. An id it does not see is
   * left out.
   */
  async versions(scope: ProjectArtifactScope<Authority>, ids: readonly string[]): Promise<ReadonlyMap<string, number>> {
    const wanted = new Set(ids);
    if (wanted.size === 0) return new Map();
    const sources = scopedSources(scope, await this.#dependencies.sources(scope.projectId));
    return new Map(projectArtifactEntries(sources).filter(({ id }) => wanted.has(id)).map(({ id, version }) => [id, version] as const));
  }

  /**
   * Images and PDFs can come from Inputs or deliverables. Only a selected file from a submitted
   * deliverable can supply MP4 bytes. All previews respect the human's media size.
   */
  async media(scope: ProjectArtifactScope<Authority>, id: string, options: { readonly path?: string } = {}): Promise<{ readonly content: Uint8Array; readonly mediaType: string }> {
    const match = ID.exec(id);
    if (match === null) throw new ProjectArtifactError("ARTIFACT_ID_INVALID");
    const [, source, key] = match as unknown as [string, string, string];
    if (source !== "input" && source !== "deliverable") throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
    if ((source === "input") !== (options.path === undefined)) throw new ProjectArtifactError("ARTIFACT_PATH_INVALID");
    const sources = scopedSources(scope, await this.#dependencies.sources(scope.projectId));
    const artifact = projectArtifactEntries(sources).find((candidate) => candidate.id === id);
    if (artifact === undefined) throw new ProjectArtifactError("ARTIFACT_NOT_FOUND");
    const largest = limitAmount(this.#limits, "outputMediaMegabytes");
    if (source === "input") {
      if (artifact.mediaType === undefined || !PREVIEW_MEDIA.has(artifact.mediaType) || (artifact.byteLength ?? 0) > largest) {
        throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
      }
      const bytes = await this.#dependencies.readInput(scope.projectId, `attachment:${key}`);
      if (bytes === undefined || bytes.byteLength !== artifact.byteLength) throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
      return { content: bytes, mediaType: artifact.mediaType };
    }
    const path = options.path!;
    if (path.length === 0 || path.length > 512 || path.startsWith("/") || path.split(/[\\/]/u).includes("..")) throw new ProjectArtifactError("ARTIFACT_PATH_INVALID");
    const latest = deliverables(sources.outputs).find(({ latest: submission }) => submission.workItemId === key)?.latest;
    if (latest === undefined || this.#dependencies.readOutputMedia === undefined) throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
    let file: { readonly content: Uint8Array; readonly mediaType: string };
    try {
      const selected = !latest.filesUnavailable && latest.files.length === latest.fileCount && path.startsWith("output/")
        ? submittedMediaPath(new Set(latest.files), path) : path;
      file = await this.#dependencies.readOutputMedia(scope.projectId,
        { workItemId: latest.workItemId, submissionId: latest.submissionId, outputRevision: latest.outputRevision }, selected);
    } catch {
      // A file that is missing, of another format or too large is simply not previewed.
      throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
    }
    const supported = /\.mp4$/iu.test(path) ? file.mediaType === "video/mp4" : PREVIEW_MEDIA.has(file.mediaType);
    if (!supported || file.content.byteLength > largest) throw new ProjectArtifactError("ARTIFACT_MEDIA_UNAVAILABLE");
    return file;
  }
}
