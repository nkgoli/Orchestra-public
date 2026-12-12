#!/usr/bin/env node
/** Compare activation reads against a fixed, append-only local event boundary.
 * node --no-warnings --expose-gc scripts/benchmark-activation.mjs --database <db> --project <id> --baseline <before-dist>
 * Each arm starts with fresh service readers. Timing covers data preparation.
 * Boot, writes, delivery, provider readiness, rendering and cold OS caches are excluded. */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { v5 as uuid } from "uuid";
import { distribution } from "./continuity-metrics.mjs";

const failure = code => Object.assign(new Error(code), { benchmarkCode: code });
const tenantId = "local";
const sha = value => createHash("sha256").update(value).digest("hex");
const defaultBuild = resolve(import.meta.dirname, "../service/dist");

async function service(directory) {
  const load = name => import(pathToFileURL(resolve(directory, name + ".js")).href);
  return Object.assign({}, ...await Promise.all([
    "domain/index", "composition/sidecar/runtime", "composition/sidecar/project-room", "infrastructure/event-store/append",
    "application/collaboration-service", "application/manager-attention-service", "application/manager-hierarchy-command-journal-service",
    "application/work-item-service", "application/manager-jira-command-service", "application/managed-task-lifecycle-service",
  ].map(load)));
}

// The normal store constructor owns schema migration and shutdown checkpoints.
// Expose just its read operations, with every query fenced to the same local
// project position. No transaction holds back WAL reclamation across rounds.
function pinnedReads(db, projectId, through, rowToEvent) {
  const range = "tenant_id = ? AND project_id = ? AND project_position > ? AND project_position <= ?";
  const feed = suffix => db.prepare("SELECT * FROM domain_events WHERE " + range + suffix + " ORDER BY project_position LIMIT ?");
  const all = feed(""), typed = feed(" AND aggregate_type = ?"), without = feed(" AND aggregate_type <> ?");
  const heads = db.prepare(`SELECT d.* FROM domain_events AS d JOIN (
      SELECT aggregate_id, MAX(aggregate_sequence) AS sequence FROM domain_events
      WHERE tenant_id = ? AND project_id = ? AND aggregate_type = ? AND project_position > ? AND project_position <= ?
      GROUP BY aggregate_id
    ) AS heads ON d.aggregate_type = ? AND d.aggregate_id = heads.aggregate_id AND d.aggregate_sequence = heads.sequence
    WHERE d.tenant_id = ? AND d.project_id = ? AND d.project_position > ? ORDER BY d.project_position LIMIT ?`);
  const tail = db.prepare(`SELECT * FROM (SELECT * FROM domain_events WHERE tenant_id = ? AND project_id = ?
    AND project_position < ? AND aggregate_type = ? ORDER BY project_position DESC LIMIT ?) ORDER BY project_position`);
  const aggregate = db.prepare(`SELECT * FROM (SELECT * FROM domain_events WHERE tenant_id = ? AND aggregate_type = ?
    AND aggregate_id = ? AND aggregate_sequence > ? AND project_id = ? AND project_position <= ?
    ORDER BY aggregate_sequence DESC LIMIT ?) ORDER BY aggregate_sequence`);
  const counters = { pages: 0, decoded: 0 };
  function decode(rows) {
    counters.pages++;
    counters.decoded += rows.length;
    return rows.map(rowToEvent);
  }
  function scoped(request) {
    if (request.tenantId !== tenantId || request.projectId !== projectId) throw failure("UNEXPECTED_READ");
  }
  const events = {
    async readProjectFeed(request) {
      scoped(request);
      const { aggregateType: type, excludeAggregateType: exclude, limit, latestPerAggregate } = request;
      const after = Number(request.after ?? 0);
      const scope = [tenantId, projectId, after, through];
      const rows = latestPerAggregate ? heads.all(tenantId, projectId, type, after, through, type, tenantId, projectId, after, limit)
        : type ? typed.all(...scope, type, limit) : exclude ? without.all(...scope, exclude, limit) : all.all(...scope, limit);
      const nextAfter = (type || exclude) && rows.length < limit ? String(through) : rows.at(-1)?.project_position?.toString();
      return { events: decode(rows), nextAfter };
    },
    async readProjectFeedTail(request) {
      scoped(request);
      const rows = tail.all(tenantId, projectId, Math.min(through + 1, Number(request.before ?? Infinity)), request.aggregateType, request.limit);
      return { events: decode(rows), nextAfter: rows.at(-1)?.project_position?.toString() };
    },
    async loadAggregate(request) {
      if (request.tenantId !== tenantId || !["work_item_channel", "workItem"].includes(request.aggregateType)) throw failure("UNEXPECTED_READ");
      return decode(aggregate.all(tenantId, request.aggregateType, request.aggregateId, request.afterSequence ?? 0,
        projectId, through, request.limit ?? -1));
    },
  };
  return { events, counters };
}

// Exercise the real journal, replay and reconciliation code. Filter at the
// group boundary before reconciliation so no in-flight Task can be activated.
// None of the write ports exist, even when replaying older service builds.
async function settleClosed({ api, events, scope, journal, snapshot, request, team, states, counts }) {
  const owners = new api.ManagerJiraCommandService({ hierarchyJournal: journal, uuid: input => uuid(input, uuid.URL) });
  const reader = new api.WorkItemService({ events });
  const closed = new Set(states.filter(state => state.lifecycle === "CLOSED").map(state => state.id));
  const refuse = () => { throw failure("UNEXPECTED_LIFECYCLE_EFFECT"); };
  const lifecycle = new api.ManagedTaskLifecycleService({
    jira: {
      async automatedWorkGroups(input) {
        const groups = (await owners.automatedWorkGroups(input)).filter(group => group.managerId === team.manager.id);
        const selected = groups.filter(group => group.workItemIds.every(id => closed.has(id)));
        counts.closedGroups = selected.length;
        counts.excludedGroups = groups.length - selected.length;
        return selected;
      },
      startAssignedFeature: refuse, activationForHandover: refuse,
    },
    workItems: {
      read(id, authority) { counts.itemReads++; return reader.read(id, authority); },
      completeManagedSubmission: refuse, projectLeadClose: refuse,
    },
    async projectWork() {
      counts.projectReads++;
      return api.projectJiraSources((await snapshot(request)).events).map(item => item.state);
    },
    // WorkItemService.read checks this permission even for an immutable reader.
    authority: () => ({ ...scope, permissions: ["workItem:write"] }), validate: async () => {},
    ready: id => api.isTeamAgent(team, id), batchReview: () => api.subagentsDoTheWork(team),
    dependencyReady: (dependency, dependent) => api.dependencySatisfied(team, dependency, dependent),
    activationState: refuse, activate: refuse, failed: refuse, mergeResult: refuse, requestSettled: refuse, taskSettled: refuse,
  });
  return [...await lifecycle.reconcile(scope.tenantId, scope.projectId, team.manager.id)].sort();
}

async function trial(api, db, projectId, head, team) {
  const { events, counters } = pinnedReads(db, projectId, head.project_position, api.rowToEvent);
  const { readSnapshotEvents: snapshot, readRecoverySnapshotEvents: recovery } = api.createActivationSnapshotReaders?.({ events }) ?? {
    readSnapshotEvents: api.createProjectSnapshotEventReader({ events }),
    readRecoverySnapshotEvents: api.createProjectSnapshotEventReader({ events, activityCapacity: 1, retainChannelHistory: false, retainActivity: false }),
  };
  const journal = new api.ManagerHierarchyCommandJournalService({ events,
    readCommandHeads: (tenant, project) => snapshot.readHeads(tenant, project, "manager_hierarchy_command") });
  const attention = new api.ManagerAttentionService({ events, digest: sha });
  const collaboration = new api.CollaborationService({ events, digest: sha });
  const scope = { tenantId, projectId };
  const channelId = api.projectRoomChannelId(tenantId, projectId);
  const channel = () => collaboration.readChannel(channelId, { ...scope, actorKind: "human", actorId: "local-user",
    classification: ["internal"], correlationId: "benchmark" });
  const tasks = () => api.readLatestRecoveryWorkItemStates({ events, projectId });
  const request = { projectId, activityLimit: 1 };
  const steps = {}, signatures = {};
  const sample = async (name, read, rows = data => data) => {
    const { decoded, pages } = counters;
    const start = performance.now();
    const result = await read();
    const elapsed = performance.now() - start;
    // Verification runs outside the measured operation. Hash incrementally so
    // a large project never needs to serialize its entire history in one string.
    const values = rows(result);
    const hash = createHash("sha256");
    for (const value of values) hash.update(JSON.stringify(value)).update("\n");
    signatures[name] = hash.digest("hex");
    steps[name] = { ms: elapsed, pages: counters.pages - pages, decoded: counters.decoded - decoded, results: values.length };
    return result;
  };
  const positions = page => [page.nextAfter, page.activityTruncated, page.workItemActivity,
    page.workItemActivityTruncated, page.workItemStateSince, ...page.events.map(event => event.id)];
  const projection = page => {
    const sources = api.projectJiraSources(page.events);
    const jira = api.projectJira(sources, { asOfPosition: page.nextAfter, asOf: head.occurred_at, truncated: false });
    const notices = api.projectManagerAttention(page.events);
    return [...jira.items, ...notices.states, ...notices.receiptHistory];
  };
  // reconcileInterruptedWork, then the read-only subset of activateProject.
  await sample("interruptedTasks", tasks);
  const page = await sample("recoverySnapshot", () => recovery(request), positions);
  await sample("recoveryChannel", channel, item => item?.messages ?? []);
  await sample("recoveryProjection", () => projection(page));
  await sample("recoveryCompleted", () => journal.completed(scope));
  await sample("recoveryReceipts", () => attention.recentCommandReceipts(scope));
  await sample("channel", channel, item => item?.messages ?? []);
  await sample("projectCommands", () => journal.projectCommands(scope));
  const states = await sample("recoverTasks", tasks);
  await sample("pendingCommands", () => journal.pending(scope));
  await sample("completedCommands", () => journal.completed(scope));
  const foreground = await sample("foregroundSnapshot", () => snapshot(request), positions);
  await sample("foregroundProjection", () => projection(foreground));
  const counts = { itemReads: 0, projectReads: 0 };
  await sample("settleClosed", () => settleClosed({ api, events, scope, journal, snapshot, request, team, states, counts }));
  Object.assign(steps.settleClosed, counts);
  signatures.groups = [counts.closedGroups, counts.excludedGroups].join(",");
  await sample("completedAfterSnapshot", () => journal.completed(scope));
  await sample("receipts", () => attention.recentCommandReceipts(scope));
  await sample("pendingAttention", () => attention.pending(scope));
  await sample("warmSnapshot", () => snapshot(request), positions);
  // A later history request can widen the activity tail. Check parity and
  // account for its additional work separately from activation.
  await sample("expandHistory", () => snapshot({ projectId }), positions);
  return { signatures, steps };
}

function summarize(samples) {
  const first = samples[0];
  const steps = Object.fromEntries(Object.entries(first).map(([name, { ms, ...counts }]) =>
    [name, { ...distribution(samples.map(sample => sample[name].ms)), ...counts }]));
  const total = ({ expandHistory, ...activation }, field) => Object.values(activation).reduce((sum, step) => sum + step[field], 0);
  const totalMs = distribution(samples.map(sample => total(sample, "ms")));
  const { expandHistory: subsequentHistoryMs, ...activationSteps } = steps;
  return { totalMs, decoded: total(first, "decoded"), steps: activationSteps, subsequentHistoryMs };
}

export async function benchmark({ project, database, baseline, build = defaultBuild, rounds = 3, position = Number.MAX_SAFE_INTEGER }) {
  if (!project || !database || !baseline || !build || !Number.isSafeInteger(position) || position < 1 ||
      !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 20) throw failure("INVALID_ARGUMENTS");
  const sides = [
    { key: "before", api: await service(baseline), samples: [] },
    { key: "current", api: await service(build), samples: [] },
  ];
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    const head = db.prepare(`SELECT global_seq, project_position, occurred_at FROM domain_events WHERE tenant_id = ?
      AND project_id = ? AND project_position <= ? ORDER BY project_position DESC LIMIT 1`).get(tenantId, project, position);
    if (!head) throw failure("PROJECT_NOT_FOUND");
    const roster = db.prepare(`SELECT json_extract(payload, '$.project.team') AS team FROM domain_events
      WHERE tenant_id = ? AND aggregate_type = 'project_registry' AND aggregate_id = 'projects:local-user'
      AND global_seq <= ? AND json_extract(payload, '$.project.id') = ? ORDER BY aggregate_sequence DESC LIMIT 1`)
      .get(tenantId, head.global_seq, project);
    const team = JSON.parse(roster?.team ?? "null");
    if (!team?.manager?.id) throw failure("PROJECT_MANAGER_NOT_FOUND");
    let reference;
    for (let i = 0; i < rounds; i++) {
      for (const side of i % 2 ? sides.toReversed() : sides) {
        globalThis.gc?.();
        const { signatures, steps } = await trial(side.api, db, project, head, team);
        reference ??= signatures;
        for (const [step, digest] of Object.entries(signatures)) {
          if (digest !== reference[step]) throw failure("SNAPSHOT_RESULT_MISMATCH:" + step);
        }
        side.samples.push(steps);
      }
    }
    return { schema: "orchestra.activation-benchmark.v1", asOfPosition: head.project_position, rounds,
      ...Object.fromEntries(sides.map(side => [side.key, summarize(side.samples)])) };
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(["project", "database", "baseline", "build", "rounds", "position"]
      .map(name => [name, { type: "string" }])) });
    const report = await benchmark({ ...values, rounds: Number(values.rounds ?? 3), position: Number(values.position ?? Number.MAX_SAFE_INTEGER) });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error?.benchmarkCode ?? "ACTIVATION_BENCHMARK_FAILED");
    process.exitCode = 1;
  }
}
