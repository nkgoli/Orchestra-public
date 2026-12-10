/** FR-RUNTIME-003/008, FR-COST-003, ADR-396: count Muse's live session increments once, with turn totals settling only their unreported remainder. */
import { hasTokens, musePromptUsage } from "./adapter-usage.js";
import { withMuseCompactionUpdate } from "./muse-compaction.js";

const CUMULATIVE_FIELDS = ["promptTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens"];
const TERMINAL_FIELDS = { promptTokens: "inputTokens", outputTokens: "outputTokens", totalTokens: "totalTokens",
  cacheReadTokens: "cachedReadTokens", cacheWriteTokens: "cachedWriteTokens" };

/** Keep each session's baseline independent, and bind final usage to the exact prompt RPC rather than the latest session. */
export function createMuseUsageStream() {
  const sessions = new Map();
  const requests = new Map();

  function session(sessionId) {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = { baseline: {}, epoch: 0, loading: 0, prompts: new Set(), context: { used: 0, size: 0 } };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function cumulativeUsage(state, counts, observed) {
    const previous = state.baseline;
    const previousInput = state.inputBaseline;
    let baseline = { ...previous, ...counts };
    // Input and optional cache counters can become known in different updates.
    // Use exclusive cumulative input so an earlier cache-only observation is
    // not charged again when its inclusive prompt count becomes measurable.
    let input = counts.promptTokens === undefined ? undefined : normalizedCumulative(baseline)?.inputTokens;
    const regressed = Object.entries(counts).some(([field, value]) => previous[field] !== undefined && value < previous[field]) ||
      input !== undefined && previousInput !== undefined && input < previousInput;
    if (regressed) {
      baseline = counts;
      input = counts.promptTokens === undefined ? undefined : normalizedCumulative(counts)?.inputTokens;
      state.epoch++;
    }
    state.baseline = baseline;
    if (input !== undefined) state.inputBaseline = input;
    else if (regressed) state.inputBaseline = undefined;
    // A replaced native counter starts a new origin. Never advance it from a
    // turn's now-stale origin, or invent negative spending.
    if (regressed || state.loading > 0 || state.prompts.size !== 1) return undefined;
    const delta = {};
    for (const [field, value] of Object.entries(counts)) {
      // An unknown first resumed count primes its origin rather than charging
      // arbitrarily much saved history to the current prompt.
      if (field !== "promptTokens" && observed.has(field) && previous[field] !== undefined) delta[field] = value - previous[field];
    }
    const usage = normalizedCumulative(delta) ?? {};
    if (input !== undefined && previousInput !== undefined) usage.inputTokens = input - previousInput;
    if (hasTokens(usage)) {
      const turn = requests.get(state.prompts.values().next().value);
      turn.reported = addCounts(turn.reported, usage);
    }
    return usage;
  }

  function advanceFinalBaseline(state, turn, result) {
    if (state.epoch !== turn.epoch) return;
    const totals = readCounts(result?.usage, TERMINAL_FIELDS);
    for (const [field, value] of Object.entries(totals)) {
      const origin = turn.baseline[field];
      const expected = origin === undefined ? undefined : origin + value;
      if (expected !== undefined && Number.isSafeInteger(expected)) {
        // A final can measure a leg whose live update lacked occupancy or a
        // valid count. Move the origin past that leg before the next prompt.
        state.baseline[field] = Math.max(state.baseline[field] ?? 0, expected);
      }
    }
    if (turn.baseline.promptTokens !== undefined && totals.promptTokens !== undefined) {
      state.inputBaseline = Math.max(state.inputBaseline ?? 0, normalizedCumulative(state.baseline)?.inputTokens ?? 0);
    }
  }

  return {
    toAdapter(line) {
      const message = parse(line);
      const key = requestKey(message?.id);
      if (!isRecord(message) || message.jsonrpc !== "2.0" || key === undefined || requests.has(key) || !isRecord(message.params)) return line;
      if (message.method === "session/new") {
        requests.set(key, { kind: "new" });
      } else if (["session/load", "session/resume"].includes(message.method) && validSession(message.params.sessionId)) {
        const state = session(message.params.sessionId);
        state.loading++;
        requests.set(key, { kind: "load", sessionId: message.params.sessionId });
      } else if (message.method === "session/prompt" && validSession(message.params.sessionId)) {
        const state = session(message.params.sessionId);
        if (state.prompts.size > 0) {
          // Overlapping prompts have no turn identity on cumulative updates.
          // Let their exact final results account for spend instead of guessing.
          state.baseline = {};
          state.inputBaseline = undefined;
          state.epoch++;
        }
        requests.set(key, { kind: "prompt", sessionId: message.params.sessionId,
          baseline: { ...state.baseline }, epoch: state.epoch, reported: {} });
        state.prompts.add(key);
      }
      return line;
    },

    fromAdapter(line) {
      line = withMuseCompactionUpdate(line);
      const message = parse(line);
      if (!isRecord(message) || message.jsonrpc !== "2.0") return [line];
      const update = message.method === "session/update" && isRecord(message.params) && validSession(message.params.sessionId) &&
        isRecord(message.params.update) ? message.params.update : undefined;
      if (update?.sessionUpdate === "usage_update") {
        const state = session(message.params.sessionId);
        if (validCount(update.used) && validCount(update.size)) state.context = { used: update.used, size: update.size };
        const meta = isRecord(update._meta) ? update._meta : {};
        const cumulative = readCumulative(meta.museCumulative);
        const usage = cumulativeUsage(state, cumulative.counts, cumulative.observed);
        const ownMeta = { ...meta };
        delete ownMeta.usage;
        if (!Object.hasOwn(meta, "usage") && !hasTokens(usage)) return [line];
        return [JSON.stringify({ ...message, params: { ...message.params, update: { ...update,
          _meta: { ...ownMeta, ...(hasTokens(usage) ? { usage } : {}) },
        } } })];
      }

      const key = requestKey(message.id);
      const request = key === undefined || message.method !== undefined ? undefined : requests.get(key);
      if (request === undefined) return [line];
      requests.delete(key);
      if (request.kind === "new") {
        if (isRecord(message.result) && validSession(message.result.sessionId)) {
          const state = session(message.result.sessionId);
          state.baseline = Object.fromEntries(CUMULATIVE_FIELDS.map(field => [field, 0]));
          state.inputBaseline = 0;
          state.epoch++;
        }
        return [line];
      }
      const state = session(request.sessionId);
      if (request.kind === "load") { state.loading--; return [line]; }
      state.prompts.delete(key);
      const totals = musePromptUsage(message.result);
      advanceFinalBaseline(state, request, message.result);
      const usage = totals === undefined ? undefined : Object.fromEntries(Object.entries(totals)
        .map(([field, value]) => [field, Math.max(0, value - (request.reported[field] ?? 0))]));
      // A later cache split cannot add spend already reported as inclusive
      // input. Inconsistent retrospective partitions retain their native result,
      // while normalized input/cache increments stay within its measured total.
      const inclusive = message.result?.usage?.inputTokens;
      if (usage !== undefined && validCount(inclusive)) {
        const inputFields = ["inputTokens", "cachedReadTokens", "cachedWriteTokens"];
        let remaining = Math.max(0, inclusive - inputFields.reduce((sum, field) => sum + (request.reported[field] ?? 0), 0));
        for (const field of inputFields) {
          if (Object.hasOwn(usage, field)) {
            usage[field] = Math.min(usage[field], remaining);
            remaining -= usage[field];
          }
        }
      }
      if (!hasTokens(usage)) return [line];
      return [JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: request.sessionId,
        update: { sessionUpdate: "usage_update", ...state.context, _meta: { usage } },
      } }), line];
    },
  };
}

function normalizedCumulative(counts) {
  return musePromptUsage({ usage: { inputTokens: counts.promptTokens, outputTokens: counts.outputTokens,
    cachedReadTokens: counts.cacheReadTokens, cachedWriteTokens: counts.cacheWriteTokens } });
}

/** Native MSP's additive cache totals omit zero. Keep that zero as an origin
 * only once a native total is known; an all-null ACP snapshot is uninitialized.
 * Omission does not invent a measured cache bucket in normalized output. */
function readCumulative(value) {
  const counts = readCounts(value);
  const observed = new Set(Object.keys(counts));
  if (isRecord(value) && ["promptTokens", "outputTokens", "totalTokens"].some(field => validCount(value[field]))) {
    for (const field of ["cacheReadTokens", "cacheWriteTokens"]) {
      if (!Object.hasOwn(value, field)) counts[field] = 0;
    }
  }
  return { counts, observed };
}

/** Read measured fields independently; unknown, null, negative and unsafe counts stay absent. */
function readCounts(value, fields = Object.fromEntries(CUMULATIVE_FIELDS.map(field => [field, field]))) {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(fields).flatMap(([field, source]) => validCount(value[source]) ? [[field, value[source]]] : []));
}

function addCounts(left, right) {
  return Object.fromEntries([...new Set([...Object.keys(left), ...Object.keys(right)])]
    .map(field => [field, (left[field] ?? 0) + (right[field] ?? 0)]));
}

function requestKey(value) {
  return typeof value === "string" || Number.isSafeInteger(value) ? JSON.stringify(value) : undefined;
}

function validSession(value) { return typeof value === "string" && value.trim().length > 0; }
function validCount(value) { return Number.isSafeInteger(value) && value >= 0; }
function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function parse(line) { try { return JSON.parse(line); } catch { return undefined; } }
