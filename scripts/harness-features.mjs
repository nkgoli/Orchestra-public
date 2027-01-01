/** Grade only outcomes observed in an isolated replay. A delivery receipt alone is never a behavior grade. */
import { createHash } from "node:crypto";

const scenarios = Object.freeze({
  "quiz": [
    "quiz-feedback",
    "quiz-score",
    "quiz-retry"
  ],
  "dog": [
    "dog-movement",
    "dog-collect",
    "dog-replay"
  ],
  "aquarium": [
    "aquarium-swim",
    "aquarium-turtle",
    "aquarium-light"
  ],
  "koi": [
    "koi-school",
    "koi-feed",
    "koi-approach"
  ]
});
const known = new Set(["passed", "failed", "inconclusive", "unsupported"]);

/** Require the same feature on desktop and touch. A concrete failure survives missing coverage elsewhere. */
export function gradeInteractions(scenario, observations) {
  const keys = Object.hasOwn(scenarios, scenario) ? scenarios[scenario] : [];
  const rows = Array.isArray(observations) ? observations : [];
  const widths = [1040, 390];
  const featureResults = keys.map(id => {
    const results = widths.map(width => {
      const matches = rows.filter(row => row?.width === width);
      if (matches.length !== 1) return "inconclusive";
      const row = matches[0];
      if (["missing", "external", "untested"].includes(row.status)) return "unsupported";
      if (["error", "covered"].includes(row.status)) return "failed";
      if (!["state", "pixels", "unconfirmed"].includes(row.status)) return "inconclusive";
      if (!Array.isArray(row.features)) return "unsupported";
      const found = row.features.filter(feature => feature?.id === id);
      if (found.length !== 1 || !known.has(found[0].status)) return "inconclusive";
      if (row.status === "unconfirmed" && row.features.every(feature => feature.status === "passed")) return "inconclusive";
      return found[0].status;
    });
    return { id, status: combine(results), desktop: results[0], phone: results[1] };
  });
  return { featureResults, interactions: combine(featureResults.map(row => row.status)) };
}

function combine(values) {
  if (values.includes("failed")) return "failed";
  if (!values.length || values.every(value => value === "unsupported")) return "unsupported";
  return values.every(value => value === "passed") ? "passed" : "inconclusive";
}

/** Select runtime assets only, never screenshots, hidden files, sources outside the build or an executable server. */
export function replayAsset(path) {
  return typeof path === "string" && path.length <= 1024 &&
    /\.(?:html?|m?js|css|svg|png|jpe?g|webp|gif|avif|ico|json|wasm|glb|gltf|bin|woff2?|ttf|wav|ogg|mp3|mp4)$/iu.test(path) &&
    path.split("/").every(part => part && !part.startsWith(".") && !/[\\:\x00-\x1f]/u.test(part) &&
      !/^(?:screenshots|evidence|node_modules)$/iu.test(part));
}

/** Replay exactly one tested product. Never splice two builds or borrow a feature from a different receipt. */
export async function replayDelivery(scenario, candidates, read, replay) {
  const witnessed = candidates.filter(page => page.witnessed);
  const selected = witnessed.length ? witnessed : candidates;
  const unknown = () => gradeInteractions(scenario, []);
  if (selected.length !== 1) return unknown();
  const { row, path: entry, bound, source } = selected[0];
  const output = entry.startsWith("output/");
  const relative = path => output ? path.slice(7) : path;
  const files = [];
  let remaining = 24 * 1024 * 1024;
  try {
    for (const [path, file] of bound) {
      if (!replayAsset(path) || path.startsWith("output/") !== output || (path !== entry && /\.html?$/iu.test(path))) continue;
      if (files.length >= 64 || (!source.commit && !row.files?.some(name => name.replace(/^output\//u, "") === relative(path)))) return unknown();
      const bytes = await read(source, path, row);
      if (!bytes?.length || bytes.length > remaining ||
          "sha256:" + createHash("sha256").update(bytes).digest("hex") !== file.digest) return unknown();
      files.push([relative(path), bytes]);
      remaining -= bytes.length;
    }
    if (!files.some(([name]) => name === relative(entry))) return unknown();
    const rows = await replay({ scenario, widths: [1040, 390], entry: relative(entry), files }, selected[0]);
    return gradeInteractions(scenario, rows);
  } catch {
    // Replaying a verified delivery is an additional observation. It cannot rewrite the original grade.
    return unknown();
  }
}
