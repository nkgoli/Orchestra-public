/** Local read contract. Accept only known fields, bounded text and the requested project. */
function invalid() { throw new Error("PROJECT_INTELLIGENCE_INVALID"); }
function string(value, limit) {
  if (typeof value !== "string" || !value || value.length > limit) invalid();
  return value;
}
function member(value, allowed) {
  if (!allowed.includes(value)) invalid();
  return value;
}
function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}
export function parseProjectIntelligence(value, projectId) {
  if (value?.projectId !== projectId || !Array.isArray(value.facts) || value.facts.length > 64 ||
      !Array.isArray(value.plan?.items) || value.plan.items.length > 64 ||
      typeof value.plan.incomplete !== "boolean" || !Number.isFinite(Date.parse(string(value.observedAt, 64)))) invalid();
  const plan = value.plan;
  return {
    projectId: string(projectId, 128), observedAt: value.observedAt, omittedFacts: count(value.omittedFacts),
    facts: value.facts.map(row => ({
      topic: member(row?.topic, ["architecture", "decision", "convention", "issue"]),
      source: string(row.source, 256), detail: string(row.detail, 420),
      standing: member(row.standing, ["recorded", "accepted", "verified", "unverified", "disputed"]),
    })),
    plan: {
      active: member(plan.active, [true, false]), limit: count(plan.limit), running: count(plan.running), queued: count(plan.queued), omitted: count(plan.omitted),
      incomplete: plan.incomplete,
      items: plan.items.map(row => ({
        id: string(row?.id, 512), key: string(row.key, 128), title: string(row.title, 240), reason: string(row.reason, 320),
        group: member(row.group, ["active", "together", "after", "inspect"]),
      })),
    },
  };
}
