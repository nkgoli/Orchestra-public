/**
 * ADR-327: limits the person sets in Orchestra. Limits fixed when an agent runtime starts arrive in
 * ORCHESTRA_RUNTIME_LIMITS; limits for one turn arrive with that turn. A missing or invalid value keeps its default.
 */

/** Read once per runtime start. */
export const RUNTIME_LIMIT_DEFAULTS = Object.freeze({
  liveMcpResponseBytes: 8 * 1024 * 1024,
  runtimeStartMs: 90_000,
  runtimeStopMs: 30_000,
  modelIdleMs: 600_000,
  compactionMs: 600_000,
  overflowCompactionAttempts: 1,
  customRequestRetries: 2,
  backgroundCommandMs: 1_800_000,
  commandYieldMs: 10_000,
  commandOutputBytes: 64 * 1024,
  backgroundCommandCount: 8,
  commandSessionCount: 128,
  /** OpenCode's own shell default, which Orchestra also supervises. */
  shellCommandMs: 120_000,
  /** One MCP tool call in OpenCode and Codex. */
  toolCallMs: 120_000,
  /** OpenCode's output tokens per response when the model reports none. */
  modelOutputTokens: 32_000,
  /** OpenCode's context window for a model that reports none (ADR-261). */
  assumedContextWindowTokens: 250_000,
  /** The image tool's wait: the service's image timeout plus fifteen seconds. */
  imageToolMs: 140_000,
  /** The Git upstream tool's wait: the service's Git timeout plus thirty seconds. */
  gitUpstreamToolMs: 90_000,
  /** The design screenshot tool's wait: the service's design drawing time plus fifteen seconds (ADR-366). */
  designToolMs: 75_000,
  /** The longest one tool call may stay open before its turn stops (ADR-373). */
  toolOpenMs: 3_600_000,
  /** Time to answer a live permission prompt before the call is denied. */
  humanPermissionMs: 600_000,
});

/** Sent with each turn. */
export const TURN_LIMIT_DEFAULTS = Object.freeze({
  attachmentCount: 10,
  attachmentBytes: 30 * 1024 * 1024,
  attachmentTotalBytes: 100 * 1024 * 1024,
  repeatedReads: 6,
});

const BOUNDS = Object.freeze({
  liveMcpResponseBytes: [1024 * 1024, 32 * 1024 * 1024],
  runtimeStartMs: [15_000, 900_000],
  runtimeStopMs: [5_000, 120_000],
  modelIdleMs: [10_000, 900_000],
  compactionMs: [15_000, 900_000],
  overflowCompactionAttempts: [0, 3],
  customRequestRetries: [0, 6],
  backgroundCommandMs: [10_000, 7_200_000],
  commandYieldMs: [0, 30_000],
  commandOutputBytes: [1024, 1024 * 1024],
  backgroundCommandCount: [1, 32],
  commandSessionCount: [8, 512],
  shellCommandMs: [10_000, 600_000],
  toolCallMs: [30_000, 3_600_000],
  modelOutputTokens: [1_024, 200_000],
  assumedContextWindowTokens: [8_000, 2_000_000],
  imageToolMs: [45_000, 915_000],
  gitUpstreamToolMs: [40_000, 1_830_000],
  designToolMs: [25_000, 615_000],
  toolOpenMs: [300_000, 86_400_000],
  humanPermissionMs: [60_000, 604_800_000],
  attachmentCount: [1, 50],
  attachmentBytes: [1024 * 1024, 200 * 1024 * 1024],
  attachmentTotalBytes: [10 * 1024 * 1024, 2_000 * 1024 * 1024],
  repeatedReads: [2, 50],
});

/** Keep each known, in-range whole number; everything else keeps its default. */
function bounded(defaults, value) {
  const source = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  return Object.freeze(Object.fromEntries(Object.entries(defaults).map(([key, fallback]) => {
    const candidate = source[key];
    const [minimum, maximum] = BOUNDS[key];
    return [key, Number.isSafeInteger(candidate) && candidate >= minimum && candidate <= maximum ? candidate : fallback];
  })));
}

let cachedText;
let cachedLimits = RUNTIME_LIMIT_DEFAULTS;

/** The runtime-start limits from the environment the service gave this runtime. */
export function runtimeLimits(environment = process.env) {
  const text = environment.ORCHESTRA_RUNTIME_LIMITS;
  if (text === undefined || text === "") return RUNTIME_LIMIT_DEFAULTS;
  if (text === cachedText) return cachedLimits;
  let value;
  try { value = JSON.parse(text); } catch { value = undefined; }
  cachedText = text;
  cachedLimits = bounded(RUNTIME_LIMIT_DEFAULTS, value);
  return cachedLimits;
}

/** The limits of one turn, from its start request. */
export function turnLimits(value) {
  return bounded(TURN_LIMIT_DEFAULTS, value);
}
