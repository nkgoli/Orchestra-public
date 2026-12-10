/** Projects peer-question delivery history and bounded Lead escalations from the cockpit’s supplied event window. */
import { TECHNICAL_COLLABORATION_SCHEMA, type TechnicalQuestion } from "./task-collaboration-service.js";
import type { ProjectTeam, ProjectJiraProjection } from "../domain/index.js";

/** Reuses the cockpit's shared event pass; never scans the feed independently. */
export function projectTechnicalCollaboration(events: readonly {
  readonly schema: string; readonly payload: object;
}[], now: string, escalationsOnly = false, attentionRefs: readonly string[] = [],
  display?: { readonly team: ProjectTeam; readonly jira: ProjectJiraProjection }) {
  const agents = new Map([...(display?.team.manager ? [display.team.manager] : []),
    ...display?.team.consultants ?? []].map((agent) => [agent.id, agent.name]));
  const tasks = new Map(display?.jira.items.map((item) => [item.id, item.key]) ?? []);
  const latest = new Map<string, TechnicalQuestion>();
  for (const event of events) {
    if (event.schema !== TECHNICAL_COLLABORATION_SCHEMA) continue;

    const question = (event.payload as { question: TechnicalQuestion }).question;
    latest.set(question.id, question);
  }
  const all = [...latest.values()].sort((a, b) => b.askedAt.localeCompare(a.askedAt) || a.id.localeCompare(b.id));
  const answered = all.filter((item) => item.answeredAt !== undefined);
  const latency = answered.map((item) => Date.parse(item.answeredAt!) - Date.parse(item.askedAt)).sort((a, b) => a - b);
  const median = latency.length ? Math.max(0, latency[Math.floor(latency.length / 2)]!) : null;
  const requested = new Set(attentionRefs);
  // Attention commits before the exchange is marked escalated. Include its exact
  // referenced exchange even if a Manager read races that second append, or the
  // append needs recovery. Ordinary peer traffic still never enters Lead context.
  const visible = escalationsOnly ? [
    ...all.filter((item) => requested.has(item.id)),
    ...all.filter((item) => item.status === "escalated" && !requested.has(item.id)),
  ].slice(0, 4) : all.slice(0, 32);
  return {
    total: all.length,
    pending: all.filter((item) => item.status === "pending").length,
    answered: answered.length,
    acknowledged: all.filter((item) => item.status === "acknowledged").length,
    escalated: all.filter((item) => item.status === "escalated").length,
    medianReplyMs: median,
    medianReplyLabel: median === null ? "—" : median < 1000 ? `${median} ms` : `${(median / 1000).toFixed(1)} s`,
    exchangeCountLabel: `${all.length} ${all.length === 1 ? "exchange" : "exchanges"}`,
    windowNotice: escalationsOnly
      ? "Up to four exchanges are included here, prioritizing pending Agent attention; the human Memory view shows the wider exchange history."
      : all.length > 32 ? "Showing the 32 most recent exchanges." : "All exchanges shown.",
    measurementNotice: "Counts describe delivery, not answer quality. Direct exchanges do not require an Agent relay. Escalations require an Agent decision.",
    items: visible.map((item) => ({ ...item,
      fromLabel: agents.get(item.from.agentId) ?? item.from.agentId,
      toLabel: agents.get(item.to.agentId) ?? item.to.agentId,
      taskPairLabel: `${tasks.get(item.from.workItemId) ?? item.from.workItemId} → ${tasks.get(item.to.workItemId) ?? item.to.workItemId}`,
      ...(item.escalationReason ? { escalationReasonLabel: item.escalationReason.replaceAll("_", " ") } : {}),
      ...(escalationsOnly && requested.has(item.id) ? { escalationRequested: true } : {}),
      statusLabel: item.status === "pending" && Date.parse(now) >= Date.parse(item.deadline)
        ? "Overdue · needs escalation" : ({ pending: "Waiting for reply", answered: "Answer awaiting acknowledgement",
          acknowledged: "Exchange complete", escalated: "Escalated to @manager" })[item.status],
    })),
  };
}
