#!/usr/bin/env node

/**
 * ADR-065: flag implicit substitute executors and constant digests in composition,
 * plus retired orchestration markers throughout production service source. These
 * are raw-text guards, not semantic proofs; exact-count waivers expose existing
 * debt and flag stale allowances when violations disappear.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSITION_ROOT = join(REPO_ROOT, "service", "src", "composition");
const SERVICE_SOURCE_ROOT = join(REPO_ROOT, "service", "src");

/**
 * Constant-digest waivers, per ADR-065 §5 and its Consequences section.
 *
 * Each entry names a file and the exact literal count it is permitted to carry today.
 * An exact count rather than a boolean, so adding one more to a waived file still fails.
 */
const WAIVERS = new Map();

/** `sha256:${"1".repeat(64)}` and friends — a digest asserted over content that is absent. */
const CONSTANT_DIGEST = /["'`]sha(?:256|512)[:-]\$\{["'][0-9a-f]["']\.repeat\(\d+\)\}|["'`]sha(?:256|512)[:-][0-9a-f]{32,}["'`]/g;

/**
 * `x === undefined ? <literal object> : y` and `x ?? <literal object>` shaped executor
 * fallbacks. The signal is a ternary or nullish-coalesce whose fallback branch constructs
 * an object literal with an `execute` or `assign` method — that is a substituted port.
 */
const SUBSTITUTED_PORT =
  /(?:\?\?|\?)\s*\{\s*(?:async\s+)?(?:execute|assign)\s*\(/g;

const LEGACY_ORCHESTRATION_MARKERS = new Map([
  ["AgentInteractionCoordinator", "service-selected role routing"],
  ["PackagedTemplateWorkflow", "fixed service-authored workflow"],
  ["DevelopmentAutonomousFactory", "service-authored project delivery factory"],
  ["development-autonomous-factory", "service-authored project delivery module"],
  ["queueAgentDrivenObjective", "service-owned objective queue"],
  ["runAgentDrivenObjective", "service-owned objective executor"],
  ["discover-command", "legacy message-to-work discovery command"],
  ["recoverManagerJiraWork", "startup replay of semantic manager work"],
  ["redispatchHandover", "automatic-redispatch naming from the superseded model"],
  ["PlanMaterializer", "fixed service-authored work graph"],
  ["plan-materializer", "fixed service-authored work-graph module"],
  ["materializeSerialPlanTask", "fixed software-delivery pipeline"],
  ["materializeSerialResearchTask", "fixed research pipeline"],
  ["runTemplateToTerminal", "alternate fixed workflow runner"],
  ["template-run", "alternate fixed workflow module"],
]);

/** Select maintained TypeScript and MJS source while excluding declaration files. */
export function isServiceSourceFile(path) {
  return (
    (path.endsWith(".ts") && !path.endsWith(".d.ts"))
    || path.endsWith(".mjs")
  );
}

/** Recursively collect production service modules while skipping test and dependency directories. */
function walk(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (entry === "tests" || entry === "node_modules") continue;
      found.push(...walk(path));
    } else if (isServiceSourceFile(path)) {
      found.push(path);
    }
  }
  return found;
}

/** Count pattern matches in raw source; these heuristics also see comments and literals. */
function count(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

/**
 * Pure inspection over `[path, source]` pairs, so the gate's own logic is testable without
 * a checkout on disk. `waivers` is injectable for the same reason.
 */
export function inspectComposition(entries, waivers = WAIVERS) {
  const failures = [];
  const stale = [];
  for (const [key, source] of entries) {
    const substitutions = count(source, SUBSTITUTED_PORT);
    if (substitutions > 0) {
      failures.push(
        `${key}: ${substitutions} substituted port fallback(s). ADR-065 §1/§2 — a `
        + `composition root may refuse a capability but never substitute one, and `
        + `simulation is selected by an explicit opt-in, never by the else-branch of a `
        + `missing dependency.`,
      );
    }
    const digests = count(source, CONSTANT_DIGEST);
    const waiver = waivers.get(key);
    const allowed = waiver?.constantDigests ?? 0;
    if (digests > allowed) {
      failures.push(
        `${key}: ${digests} constant digest literal(s), ${allowed} permitted. ADR-065 §5 — `
        + `a constant standing in for a digest asserts something about content that no `
        + `content backs, inside the mechanism used to detect exactly that.`,
      );
    } else if (waiver !== undefined && digests < allowed) {
      stale.push(
        `${key}: waiver permits ${allowed} constant digest(s) but only ${digests} remain — `
        + `lower the waiver in scripts/check-composition-boundary.mjs.`,
      );
    }
  }
  return { failures, stale };
}

/**
 * The service may validate and persist an explicit manager command; it must not choose
 * the next actor, replay a human objective, or advance a fixed workflow itself. Keep the
 * check source-wide so moving one of these mechanisms out of composition cannot evade it.
 */
export function inspectLegacyOrchestration(entries) {
  const failures = [];
  for (const [key, source] of entries) {
    const searchable = `${key}\n${source}`;
    for (const [marker, description] of LEGACY_ORCHESTRATION_MARKERS) {
      if (searchable.includes(marker)) {
        failures.push(
          `${key}: legacy marker ${marker} (${description}). ADR-067/071/072/077/078 — `
          + `the Project Lead owns workflow decisions; Orchestra is a validated command, `
          + `event, and projection pipe.`,
        );
      }
    }
  }
  return failures;
}

export { WAIVERS };

/** Only scan the working tree when run as the gate, not when imported by its test. */
if (process.argv[1] !== undefined && import.meta.url.endsWith("check-composition-boundary.mjs")
    && process.argv[1].endsWith("check-composition-boundary.mjs")) {
  const entries = walk(COMPOSITION_ROOT).map((file) => [
    relative(REPO_ROOT, file).split("/").join(sep),
    readFileSync(file, "utf8"),
  ]);
  const productionEntries = walk(SERVICE_SOURCE_ROOT).map((file) => [
    relative(REPO_ROOT, file).split("/").join(sep),
    readFileSync(file, "utf8"),
  ]);
  const { failures: compositionFailures, stale } = inspectComposition(entries);
  const failures = [
    ...compositionFailures,
    ...inspectLegacyOrchestration(productionEntries),
  ];

  for (const note of stale) process.stdout.write(`note: ${note}\n`);

  if (failures.length > 0) {
    process.stderr.write("ADR-065 composition boundary gate failed:\n");
    for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `ADR-065 composition boundary gate passed `
      + `(${entries.length} composition module(s), ${productionEntries.length} service `
      + `module(s), ${WAIVERS.size} waived).\n`,
    );
  }
}
