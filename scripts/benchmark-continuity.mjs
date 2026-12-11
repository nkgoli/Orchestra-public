import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { distribution, projectRecords, runtimeMetrics } from "./continuity-metrics.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const types = ["workItem", "manager_hierarchy_command"];

async function loadService(directory) {
  const load = name => import(pathToFileURL(resolve(directory, name + ".js")).href);
  return Object.assign({}, ...await Promise.all([
    "domain/index", "application/project-memory-context", "application/manager-context-view", "application/relevant-project-memory",
    "composition/sidecar/runtime", "infrastructure/event-store/append", "infrastructure/runtime/manager-mcp-prompt",
    "infrastructure/runtime/task-model-context", "infrastructure/runtime/manager-continuity-context",
  ].map(load)));
}

function capture(db, projectId, position) {
  const head = db.prepare("SELECT project_position, occurred_at FROM domain_events WHERE tenant_id = 'local' AND project_id = ? AND project_position <= ? ORDER BY project_position DESC LIMIT 1").get(projectId, position);
  if (!head) throw new Error("PROJECT_NOT_FOUND");
  const through = head.project_position;
  const select = filtered => db.prepare(`SELECT current.* FROM domain_events AS current JOIN (
    SELECT aggregate_id, MAX(aggregate_sequence) AS sequence FROM domain_events
    WHERE tenant_id = 'local' AND project_id = ? AND aggregate_type = ? ${filtered ? "AND project_position > ?" : ""} AND project_position <= ? GROUP BY aggregate_id
    ) AS heads ON current.aggregate_type = ? AND current.aggregate_id = heads.aggregate_id AND current.aggregate_sequence = heads.sequence
    WHERE current.tenant_id = 'local' AND current.project_id = ? AND current.project_position > ?
    ORDER BY current.project_position LIMIT ?`);
  const prior = select(false), incremental = select(true);
  const read = (type, after, limit, filtered) => filtered
    ? incremental.all(projectId, type, after, through, type, projectId, after, limit)
    : prior.all(projectId, type, through, type, projectId, after, limit);
  const rows = [...types, "projectPlan", "projectDesign", "projectDiagram"].flatMap(type => read(type, 0, -1))
    .sort((left, right) => left.project_position - right.project_position);
  if (!rows.some(row => row.aggregate_type === "workItem")) throw new Error("NO_TASKS");
  return { rows, read, projectId, asOf: head.occurred_at, asOfPosition: String(through) };
}

async function prepare(service, data) {
  const { projectId, asOf, asOfPosition } = data;
  const events = data.rows.map(service.rowToEvent);
  let decoded = 0;
  const feed = {
    async readProjectFeed({ aggregateType, after = "0", limit }) {
      const selected = aggregateType === undefined
        ? events.filter(event => Number(event.projectFeed.position) > Number(after)).slice(0, limit)
        : data.read(aggregateType, Number(after), limit, Boolean(snapshot.readHeads)).map(service.rowToEvent);
      if (aggregateType) decoded += selected.length;
      return { events: selected, nextAfter: selected.length < limit ? asOfPosition : selected.at(-1).projectFeed.position };
    },
  };
  const snapshot = service.createProjectSnapshotEventReader({ events: feed, retainActivity: false });
  await snapshot({ projectId });
  const heads = async aggregateType => {
    if (snapshot.readHeads) return snapshot.readHeads("local", projectId, aggregateType);
    const loaded = [];
    let after;
    for (;;) {
      const page = await feed.readProjectFeed({ aggregateType, after, limit: 512 });
      loaded.push(...page.events);
      if (page.events.length < 512) return loaded;
      after = page.nextAfter;
    }
  };
  const project = { id: projectId, name: "Replay", organization: "Local", environment: "Development",
    dataClassification: "local", team: { consultants: [] }, revision: 1, updatedAt: asOf };
  const jira = service.projectJira(service.projectJiraSources(events), { asOf, asOfPosition });
  const memory = (retrieval = true) => service.selectOrchestraObservedMemory({ project, requirementSets: [], plans: [], jira,
    events, observedAt: asOf, digest, retrieval });
  const identity = { projectId, manager: { id: "manager", name: "Agent" }, consultants: [{ id: "worker", name: "Worker" }] };
  const query = "What just finished and what is still waiting?";
  const source = { jira, truncated: false, projectPlans: [], requirementSets: [], planVersions: [], consultations: [],
    projectPlan: service.latestProjectPlan(events, projectId), projectDesigns: service.latestProjectDesigns(events, projectId),
    projectDiagrams: service.latestProjectDiagrams(events, projectId),
    materialUpdates: [], commandReceipts: [], consultantResponseFailures: [], managerTurnFailures: [], outputFiles: [],
    deliveryPreview: { state: "idle" }, subagentTurns: { running: 0, queued: [], limit: 6 } };
  const projectMemory = memory();
  const overview = () => service.managerContextOverview({ ...source, projectMemory }, identity, query);
  function promptMetrics(sessionKind) {
    const projectContext = { ...source, sessionKind, ...(sessionKind === "project" ? { projectMemory } : {}) };
    const view = service.managerContextOverview(projectContext, identity, query);
    const input = { ...identity, projectContext, sessionKind, trigger: "humanMessage", sourceMessageId: "message",
      conversation: [{ authorKind: "human", messageId: "message", content: query }], preparedMcpOverview: JSON.stringify(view) };
    return { recentResults: view.recentResults?.length ?? 0, activeTasks: view.work.active,
      initialBytes: Buffer.byteLength(service.managerMcpPrompt(input)),
      unchangedBytes: Buffer.byteLength(service.managerMcpPrompt({ ...input, previousMcpOverview: input.preparedMcpOverview })) };
  }
  const workList = async (scopes = ["active"]) => {
    decoded = 0;
    const records = (await Promise.all(types.map(heads))).flat();
    const sources = service.projectJiraSources(records);
    const list = service.projectJiraWorkList?.(sources) ?? service.projectJira(sources, { asOf, asOfPosition });
    return { decoded, pages: scopes.map(scope =>
      service.managerWorkPage({ jira: list }, projectId, { scope }, digest)) };
  };
  const projectBaseline = service.compileManagerProjectContinuity({ ...source, projectMemory });
  const linked = [];
  for (const item of jira.items) {
    if (!item.dependencyWorkItemIds.length && !item.executionContract?.reviewTask && !item.request?.fixOf) continue;
    const contract = item.executionContract ?? undefined;
    const task = { workItemId: item.id, workItemKey: item.key, workItemVersion: item.version, lifecycle: item.state,
      scope: { workKind: item.workKind, tenantId: "local", projectId }, outcomeRef: "description:" + item.description, requirementRefs: [], constraints: [],
      decisionAndSourceRefs: contract?.decisionAndSourceRefs ?? [], dependencyWorkItemIds: item.dependencyWorkItemIds,
      executionContract: contract };
    task.projectBaseline = service.compileConsultantProjectBaseline(projectBaseline, task, item.assignedTo?.id ?? "worker",
      undefined, undefined, source.projectPlan);
    if (!task.projectBaseline.linkedTaskHandoff) continue;
    const resolved = { objective: item.title, requirements: [], acceptanceCriteria: contract?.acceptanceCriteria ?? [],
      decisionsAndSources: task.decisionAndSourceRefs };
    const brief = service.taskBootstrapContext(task, resolved);
    const followup = service.taskReplyContinuity(task);
    const rows = brief.linkedTaskHandoff?.items ?? [];
    linked.push({ id: item.id, brief: bytes(brief), followup: bytes(followup), references: rows.map(row => row.workItemId),
      scopedChecks: rows.filter(row => row.reportedCheckScope !== undefined).length });
  }
  const sum = field => linked.reduce((total, row) => total + row[field], 0);
  const result = await workList(["active", "closed", "all", "attention"]);
  const selected = service.selectRelevantProjectMemory(projectMemory, query);
  return { workList, memory, overview, pages: result.pages, memoryDigest: digest(JSON.stringify([projectMemory, selected])),
    linkedIds: linked.map(row => [row.id, row.references]),
    stats: { taskCount: jira.items.length, decodedHeadsPerList: result.decoded, conversation: promptMetrics("human"),
      coordinator: promptMetrics("project"), linkedTasks: linked.length, linkedRecordsShown: linked.flatMap(row => row.references).length,
      checkScopesShown: sum("scopedChecks"), linkedBriefBytes: sum("brief"), linkedFollowupBytes: sum("followup") } };
}

async function compare(data, directories, rounds) {
  const entries = [];
  for (const [label, directory] of directories) {
    const replay = await prepare(await loadService(directory), data);
    const reference = entries[0]?.replay;
    if (reference && (reference.memoryDigest !== replay.memoryDigest || JSON.stringify(reference.pages) !== JSON.stringify(replay.pages) ||
        JSON.stringify(reference.linkedIds) !== JSON.stringify(replay.linkedIds))) throw new Error("SNAPSHOT_RESULT_MISMATCH");
    entries.push({ label, replay, ms: { workList: [], memory: [], overview: [] } });
  }
  for (let round = -2; round < rounds; round++) {
    for (const { replay, ms } of round % 2 === 0 ? entries : entries.toReversed()) {
      for (const step of Object.keys(ms)) {
        const start = performance.now();
        await replay[step]();
        if (round >= 0) ms[step].push(performance.now() - start);
      }
    }
  }
  return Object.fromEntries(entries.map(({ label, ms, replay }) => [label, {
    ...replay.stats, warmActiveListMs: distribution(ms.workList),
    observedTaskMemoryMs: distribution(ms.memory), overviewFromPreparedStateMs: distribution(ms.overview),
  }]));
}

async function main() {
  const { values } = parseArgs({ options: Object.fromEntries(["project", "database", "baseline", "build", "logs", "since", "rounds", "position"]
    .map(name => [name, { type: "string" }])) });
  const { project, database, baseline, build = "service/dist", logs, since } = values;
  const rounds = Number(values.rounds ?? 20);
  const position = Number(values.position ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(position) || position < 1 || !project || !(database || logs) || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100 ||
      (since && !Number.isFinite(Date.parse(since)))) throw new Error("INVALID_ARGUMENTS");
  const report = { schema: "orchestra.continuity-benchmark.v1" };
  if (database) {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON");
      const data = capture(db, project, position);
      report.asOfPosition = data.asOfPosition;
      report.replay = await compare(data, [...(baseline ? [["before", baseline]] : []), ["current", build]], rounds);
    } finally { db.close(); }
  }
  if (logs) report.recorded = await runtimeMetrics(projectRecords(logs, project, since ? Date.parse(since) : 0));
  console.log(JSON.stringify(report, null, 2));
}

main().catch(error => {
  console.error(["PROJECT_NOT_FOUND", "NO_TASKS", "SNAPSHOT_RESULT_MISMATCH", "INVALID_ARGUMENTS"].includes(error.message)
    ? error.message : "CONTINUITY_BENCHMARK_FAILED");
  process.exitCode = 1;
});
