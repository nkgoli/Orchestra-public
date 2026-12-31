/** Summarize persisted reliability on demand. No workspace, chat, provider or process state is needed. */
import type { ProjectReliability, ReliabilityCause } from "@orchestra/schemas/wire/project-reliability";
import { CANDIDATE_MERGE_AGGREGATE_TYPE, PROJECT_CHECK_RUN_AGGREGATE_TYPE, REQUEST_UNDO_AGGREGATE_TYPE } from "../../application/index.js";
import type { CommittedDomainEvent, ProjectJiraSource } from "../../domain/index.js";
import type { EventStorePort } from "../../ports/index.js";
import { projectCandidateHistory } from "./project-git-changes.js";

const attempts = new Set([CANDIDATE_MERGE_AGGREGATE_TYPE, PROJECT_CHECK_RUN_AGGREGATE_TYPE, "project_git_publication"]);
const retained = new Set(["project_workspace", "project_git_candidate"]);
const day = 86400000;
const delivered = new Set(["COMPLETED", "FIXED", "VERIFIED"]);
const featureKinds = new Set(["implementation", "story", "design", "bug", "release"]);
type Feature = ProjectReliability["features"][number];

type ProjectSnapshot = { readonly events: readonly CommittedDomainEvent[]; readonly nextAfter?: string };

/** Keep just one project's compact counters and dated feature rows for paging. The service checks access
 * on every read. A new feed position (including an undo), UTC date, or project invalidates this cache. */
export function createReliabilityReader(store: Pick<EventStorePort, "readProjectFeed">, tenantId: string,
  readSources: (events: readonly CommittedDomainEvent[]) => readonly ProjectJiraSource[]) {
  let last: { key: string; data: Promise<ReturnType<typeof projectReliability>> } | undefined;
  return async (projectId: string, snapshot: ProjectSnapshot, now: string, offset: number) => {
    const key = JSON.stringify([projectId, snapshot.nextAfter, now.slice(0, 10)]);
    if (!snapshot.nextAfter || last?.key !== key) {
      const data = reliabilityLedger(store, tenantId, projectId, snapshot).then(ledger =>
        projectReliability(tenantId, projectId, readSources(snapshot.events), ledger, now));
      last = { key, data };
      void data.catch(() => { if (last?.data === data) last = undefined; });
    }
    return (await last.data)(offset);
  };
}

/** Use current Task heads, including archived work. Only the three Git ledgers need superseded
 * attempts. Read those in small batches, bounded at the same project cursor even during a merge. */
export async function reliabilityLedger(store: Pick<EventStorePort, "readProjectFeed">, tenantId: string, projectId: string,
  snapshot: ProjectSnapshot) {
  const ledger = snapshot.events.filter(event => retained.has(event.aggregate.type) ||
    event.aggregate.type === REQUEST_UNDO_AGGREGATE_TYPE);
  const boundary = Number(snapshot.nextAfter ?? 0);
  if (!ledger.some(event => event.aggregate.type === "project_git_candidate")) return ledger;
  for (const aggregateType of attempts) {
    if (!snapshot.events.some(event => event.aggregate.type === aggregateType)) continue;
    let after = "0";
    while (Number(after) < boundary) {
      const page = await store.readProjectFeed({ tenantId, projectId, aggregateType, after, limit: 256 });
      for (const event of page.events) {
        if (event.aggregate.type === aggregateType && Number(event.projectFeed?.position) <= boundary) ledger.push(event);
      }
      if (page.events.length < 256) break;
      if (!page.nextAfter || Number(page.nextAfter) <= Number(after)) throw new Error("PROJECT_RELIABILITY_CURSOR_INVALID");
      after = page.nextAfter;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  return ledger;
}

function median(times: number[]) {
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return Math.round((times[mid]! + times[Math.floor((times.length - 1) / 2)]!) / 2);
}

/** Build all-time Task counts and a page of delivered requests. Elapsed time spans first assignment
 * through last delivery, so parallel work and restarts never double-count wall time. */
export function projectReliability(tenantId: string, projectId: string, sources: readonly ProjectJiraSource[],
  ledger: readonly CommittedDomainEvent[], now: string): (offset: number) => ProjectReliability {
  const history = projectCandidateHistory(ledger, tenantId, projectId);
  const causes: Record<ReliabilityCause, number> = { checks: 0, timeout: 0, conflict: 0, blocked: 0 };
  const items = new Map(sources.filter(({ state }) => state.tenantId === tenantId && state.projectId === projectId)
    .map(source => [source.state.id, source]));
  const groups = new Map<string, { title: string; tasks: number; feature: boolean; start: number; end: number }>();
  let tasks = 0, affected = 0, recovered = 0, reverted = 0;
  for (const { state, request } of items.values()) {
    if (state.kind === "epic" || state.kind === "feature") continue;
    tasks++;
    const issues = new Set<ReliabilityCause>();
    let failedAt = -Infinity, reversed = false;
    let latest: ReturnType<typeof history.get>, submittedGit = false;
    for (const submission of state.submissions) {
      for (const ref of submission.artifactRefs) {
        if (!ref.startsWith("artifact:git-candidate:")) continue;
        submittedGit = true;
        const candidate = history.get(ref.slice("artifact:git-candidate:".length));
        latest = candidate?.workItemId === state.id ? candidate : undefined;
        if (!latest) continue;
        reversed ||= latest.reverted;
        for (const failure of latest.failures) {
          issues.add(failure.cause);
          failedAt = Math.max(failedAt, Date.parse(failure.at));
        }
      }
    }
    if (reversed) reverted++;
    const merged = latest?.status?.status === "integrated" && !latest.reverted;
    const mergedAt = merged && latest?.status ? Date.parse(latest.status.statusRecordedAt) : -Infinity;
    const verifiedAt = latest?.checks?.status === "passed" ? Date.parse(latest.checks.recordedAt) : -Infinity;
    if (issues.size) {
      affected++;
      for (const cause of issues) causes[cause]++;
      if (merged && verifiedAt > -Infinity && Math.max(mergedAt, verifiedAt) > failedAt) recovered++;
    }

    // Modern requests group flat Tasks. Older projects use an explicit parent Feature.
    const parent = state.parentId && items.get(state.parentId)?.state;
    const feature = parent && parent.kind === "feature" ? parent : undefined;
    const key = request ? "request:" + request.requestId : "item:" + (feature?.id ?? state.id);
    const title = request?.title || (feature?.titleRef ?? state.titleRef).replace(/^[^:]+:/u, "").trim() || state.key;
    const group = groups.get(key) ?? { title: title.slice(0, 160), tasks: 0, feature: !!feature, start: Infinity, end: -Infinity };
    group.feature ||= featureKinds.has(state.kind);
    group.tasks++;
    const start = Date.parse(state.assignments[0]?.assignedAt ?? request?.filedAt ?? "");
    group.start = Math.min(group.start, start);
    const resolution = state.resolutions.at(-1);
    const end = Date.parse(resolution?.resolvedAt ?? "");
    if (state.lifecycle !== "CLOSED" || state.reconciliationRequired || !delivered.has(resolution?.code ?? "") ||
        (submittedGit && (!merged || latest?.checks && latest.checks.status !== "passed")) ||
        (feature && (feature.lifecycle !== "CLOSED" || feature.reconciliationRequired ||
          !delivered.has(feature.resolutions.at(-1)?.code ?? "")))) group.end = NaN;
    group.end = Math.max(group.end, end, mergedAt, verifiedAt);
    groups.set(key, group);
  }
  const features: Feature[] = [];
  for (const { title, tasks: count, start, end, feature } of groups.values()) {
    if (!feature || !Number.isFinite(end)) continue;
    features.push({ title, tasks: count, completedAt: new Date(end).toISOString(),
      elapsedMs: Number.isFinite(start) && start <= end ? end - start : null });
  }
  features.sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.title.localeCompare(b.title));
  const today = Math.floor(Date.parse(now) / day) * day;
  const weeks = Array.from({ length: 4 }, (_, i) => {
    const from = today - (27 - 7 * i) * day;
    const rows = features.filter(row => Date.parse(row.completedAt) >= from && Date.parse(row.completedAt) < from + 7 * day);
    return { start: new Date(from).toISOString(), features: rows.length,
      medianMs: median(rows.flatMap(row => row.elapsedMs === null ? [] : [row.elapsedMs])) };
  });
  return offset => ({ projectId, tasks, affected, recovered, reverted, causes, completed: features.length, weeks,
    offset, features: features.slice(offset, offset + 10) });
}
