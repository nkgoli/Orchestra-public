/** MEM-101/105: bounded, deterministic delivery of current knowledge, never instructions. */
import type { ManagerProjectMemoryItem } from "../ports/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort, type ProjectJiraItem } from "../domain/index.js";

const ignoredWords = new Set("a an and are as at be been but by can did do does for from has have how i in is it me of on or our please that the their them then there these they this to was we were what when where which who why will with would you your".split(" "));
/** Measures the serialized UTF-8 payload, including metadata, against the brief byte budget. */
const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/** Keep exact identifiers and their words, so a request for "pond camera" can find
 * an earlier observation about updatePondCamera without matching "correspond". */
function words(text: string, lower = text.toLocaleLowerCase("en-US")): Set<string> {
  const tokens = new Set(lower.match(/[\p{L}\p{N}]+/gu) ?? []);
  if (/[a-z][A-Z]|[A-Z][A-Z][a-z]/u.test(text)) {
    const separated = text.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2");
    for (const word of separated.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? []) tokens.add(word);
  }
  return tokens;
}

/** Most short queries have no hit. Only tokenize possible hits, preserving whole Unicode word matches. */
function matchingWords(text: string, terms: readonly string[]): ReadonlySet<string> | undefined {
  const lower = text.toLocaleLowerCase("en-US");
  if (terms.length <= 8 && !terms.some(term => lower.includes(term))) return undefined;
  return words(text, lower);
}

/** Saved topic keys are explicit labels, never authority or inferred instructions. */
export function memoryTopic(item: ManagerProjectMemoryItem) {
  if (item.factKind !== "memoryRecord" || item.governance !== "accepted" || item.classification !== "internal" ||
      item.trust === "quarantined" || item.report || typeof item.content !== "string" ||
      !["verified", "unverified", "disputed"].includes(item.epistemic)) return undefined;
  const topic = item.agentKey?.toLowerCase().split(/[.:_-]/u, 1)[0];
  return topic === "architecture" || topic === "decision" || topic === "convention" || topic === "issue" ? topic : undefined;
}

/** A topic note can cite the Task that wrote it. A resolved issue, revoked
 * source or invalid evidence belongs to history, not the current brief. */
export function currentTopicNotes(items: readonly ProjectJiraItem[]) {
  let byId: Map<string, ProjectJiraItem> | undefined;
  return (note: ManagerProjectMemoryItem) => {
    const topic = memoryTopic(note);
    if (!topic) return undefined;
    for (const ref of note.provenance.derivedFrom) {
      byId ??= new Map(items.map(item => [item.id, item]));
      const item = byId.get(ref);
      if (!item && !ref.startsWith("task:")) continue;
      if (!item || item.state === "CANCELLED" || item.reconciliationRequired || item.detail === "summary" ||
          item.evidence.some(entry => entry.quarantined) ||
          item.state === "CLOSED" && (topic === "issue" || item.latestResolution?.code !== "COMPLETED") ||
          topic !== "issue" && item.checks.some(check => check.required && check.state === "FAILED")) return undefined;
    }
    return topic;
  };
}

/** Select complete records so content hashes and signed delivery remain exact. */
export function selectRelevantProjectMemory(source: readonly ManagerProjectMemoryItem[], query: string,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS, cited: ReadonlySet<string> = new Set(),
  tasks: readonly ProjectJiraItem[] = [], relatedTasks: ReadonlySet<string> = new Set()) {
  const briefBytes = limitAmount(limits, "memoryBriefKib");
  const briefRecords = limits.value("memoryBriefRecords");
  const terms = [...words(query.slice(0, 8192))].filter(word => word.length > 1 && !ignoredWords.has(word)).slice(0, 64);
  /** Choose current heads before filtering; an older accepted version must not survive a newer removed or quarantined head. */
  const heads = new Map<string, ManagerProjectMemoryItem>();
  for (const item of source) {
    const prior = heads.get(item.recordId);
    if (!prior || item.version > prior.version) heads.set(item.recordId, item);
  }
  // Fill spare brief space with one recent standing note per topic. Direct
  // citations and actual query matches always rank higher. A dispute must be
  // retrieved deliberately, never reintroduced by the fallback.
  const defaults = new Map<string, ManagerProjectMemoryItem>();
  const current = currentTopicNotes(tasks);
  const historical = new Set<string>();
  for (const item of heads.values()) {
    const topic = current(item);
    if (!topic && memoryTopic(item)) historical.add(item.recordId);
    if (!topic || item.epistemic === "disputed") continue;
    const prior = defaults.get(topic);
    if (!prior || prior.freshness < item.freshness) defaults.set(topic, item);
  }
  const standing = new Set(defaults.values());
  const ranked = (terms.length === 0 && !cited.size && !relatedTasks.size ? [...standing] : [...heads.values()]).flatMap(item => {
    if (historical.has(item.recordId) || item.governance !== "accepted" || item.trust === "quarantined" || item.classification !== "internal" ||
        !["verified", "unverified", "disputed"].includes(item.epistemic) ||
        item.factKind === "communication" || typeof item.content !== "string" ||
        item.content.length > briefBytes) return [];
    const label = matchingWords(`${item.title} ${item.agentKey ?? ""} ${item.recordId}`, terms);
    const body = matchingWords(item.content, terms);
    // An exact Task citation outranks any number of incidental word matches. It
    // still has to be a current, authorized head and fit the delivery budget.
    const direct = cited.has(item.recordId) || (item.provenance && cited.has(item.provenance.sourceRef));
    // A Task can change owners and names. Carry its current decisions, conventions and
    // architecture by their durable source even if the new assignment uses different words.
    const topic = memoryTopic(item);
    const inherited = topic && topic !== "issue" && item.epistemic !== "disputed" &&
      item.provenance.derivedFrom.some(ref => relatedTasks.has(ref));
    const score = terms.reduce((total, term) => total + (label?.has(term) ? 4 : body?.has(term) ? 1 : 0),
      direct ? 1024 : inherited ? 512 : 0);
    return score === 0 && !standing.has(item) ? [] : [{ item, score }];
  }).sort((a, b) => b.score - a.score || b.item.freshness.localeCompare(a.item.freshness) ||
    a.item.recordId.localeCompare(b.item.recordId));
  /** Keep complete records and their hashes intact; skip a record that would exceed the serialized brief budget. */
  const memory: ManagerProjectMemoryItem[] = [];
  let deliveredBytes = 2;
  for (const { item } of ranked) {
    if (memory.length === briefRecords) break;
    const extra = byteLength(item) + Number(memory.length > 0);
    if (deliveredBytes + extra > briefBytes) continue;
    memory.push(structuredClone(item));
    deliveredBytes += extra;
  }
  return { memory, selection: {
    policyVersion: "project-memory-relevant-v1" as const, recordLimit: briefRecords,
    byteLimit: briefBytes, availableRecords: heads.size, deliveredRecords: memory.length,
    omittedRecords: heads.size - memory.length, deliveredBytes,
  } };
}
