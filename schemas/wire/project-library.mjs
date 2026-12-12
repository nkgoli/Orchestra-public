/** Validated on both sides of the local session. Only plain text crosses this boundary. */
export const LIBRARY_LIMITS = Object.freeze({ workflows: 40, releases: 256, name: 80, instructions: 8000, receipt: 320, bytes: 128 * 1024 });
const exact = (v, fields) => v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === fields.length && fields.every(field => Object.hasOwn(v, field));
const text = (v, length, multiline = false) => typeof v === "string" && v.length <= length &&
  v === v.trim() && !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(v) && (multiline || !/[\r\n\t]/u.test(v));
const sha = v => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(v);
function invalid() { throw new TypeError("PROJECT_LIBRARY_INVALID"); }

export function parseLibraryItems(kind, value) {
  if ((kind !== "workflows" && kind !== "releases") || !Array.isArray(value) ||
      value.length > LIBRARY_LIMITS[kind]) invalid();
  const ids = new Set(), names = new Set();
  for (const entry of value) {
    if (kind === "workflows") {
      if (!exact(entry, ["id", "name", "instructions"]) ||
          typeof entry.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/u.test(entry.id) ||
          !text(entry.name, LIBRARY_LIMITS.name) || !entry.name ||
          !text(entry.instructions, LIBRARY_LIMITS.instructions, true) || !entry.instructions ||
          ids.has(entry.id) || names.has(entry.name.toLowerCase())) invalid();
      ids.add(entry.id);
      names.add(entry.name.toLowerCase());
    } else {
      if (!exact(entry, ["candidateId", "commitSha", "releaseSha", "pushed", "deployed", "productionVerified"]) ||
          !text(entry.candidateId, 256) || !entry.candidateId || ids.has(entry.candidateId) ||
          !sha(entry.commitSha) || !sha(entry.releaseSha) ||
          ![entry.pushed, entry.deployed, entry.productionVerified].every(v => text(v, LIBRARY_LIMITS.receipt)) ||
          !(entry.pushed || entry.deployed) || (entry.productionVerified && !entry.deployed)) invalid();
      ids.add(entry.candidateId);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > LIBRARY_LIMITS.bytes) invalid();
  return value;
}

export function parseLibraryView(kind, projectId, value) {
  if (!exact(value, ["projectId", "collection", "version", "items"]) ||
      value.projectId !== projectId || value.collection !== kind ||
      !Number.isSafeInteger(value.version) || value.version < 0) invalid();
  parseLibraryItems(kind, value.items);
  return value;
}
