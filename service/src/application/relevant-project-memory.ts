/** MEM-101/105: bounded, deterministic delivery of current knowledge, never instructions. */
import type { ManagerProjectMemoryItem } from "../ports/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../domain/index.js";

const ignoredWords = new Set("a an and are as at be been but by can did do does for from has have how i in is it me of on or our please that the their them then there these they this to was we were what when where which who why will with would you your".split(" "));
/** Measures the serialized UTF-8 payload, including metadata, against the brief byte budget. */
const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/** Extracts distinct Unicode search terms while discarding short tokens and common connective words. */
function words(text: string): Set<string> {
  return new Set((text.toLocaleLowerCase("en-US").match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 1 && !ignoredWords.has(word)));
}

/** Most short queries have no hit. Only tokenize possible hits, preserving whole Unicode word matches. */
function matchingWords(text: string, terms: readonly string[]): ReadonlySet<string> | undefined {
  const lower = text.toLocaleLowerCase("en-US");
  if (terms.length <= 8 && !terms.some(term => lower.includes(term))) return undefined;
  return new Set(lower.match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Select complete records so content hashes and signed delivery remain exact. */
export function selectRelevantProjectMemory(source: readonly ManagerProjectMemoryItem[], query: string,
  limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS, cited: ReadonlySet<string> = new Set()) {
  const briefBytes = limitAmount(limits, "memoryBriefKib");
  const briefRecords = limits.value("memoryBriefRecords");
  const terms = [...words(query.slice(0, 8192))].slice(0, 64);
  /** Choose current heads before filtering; an older accepted version must not survive a newer removed or quarantined head. */
  const heads = new Map<string, ManagerProjectMemoryItem>();
  for (const item of source) {
    const prior = heads.get(item.recordId);
    if (!prior || item.version > prior.version) heads.set(item.recordId, item);
  }
  const ranked = (terms.length === 0 && !cited.size ? [] : [...heads.values()]).flatMap(item => {
    if (item.governance !== "accepted" || item.trust === "quarantined" || item.classification !== "internal" ||
        !["verified", "unverified", "disputed"].includes(item.epistemic) ||
        item.factKind === "communication" || typeof item.content !== "string" ||
        item.content.length > briefBytes) return [];
    const label = matchingWords(`${item.title} ${item.agentKey ?? ""} ${item.recordId}`, terms);
    const body = matchingWords(item.content, terms);
    // An exact Task citation outranks any number of incidental word matches. It
    // still has to be a current, authorized head and fit the delivery budget.
    const direct = cited.has(item.recordId) || (item.provenance && cited.has(item.provenance.sourceRef));
    const score = terms.reduce((total, term) => total + (label?.has(term) ? 4 : body?.has(term) ? 1 : 0), direct ? 512 : 0);
    return score === 0 ? [] : [{ item, score }];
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
